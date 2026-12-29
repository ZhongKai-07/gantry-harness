"""Docker sandbox backend: execute() runs in a per-user container.

Mirrors LocalShellBackend's structure (FilesystemBackend + SandboxBackendProtocol):
file tools keep serving the host workspace — the same directories are bind-mounted
into the container, so shell and file tools see one consistent filesystem. Only
shell execution moves behind the container boundary.

Each exec runs in its own process group inside the container and records its
leader PID, so timeouts and caller cancellation can reap the whole process tree
(killing the docker client alone leaves container-side processes running).
"""

import asyncio
import hashlib
import logging
import subprocess
import time
import uuid
from pathlib import Path

from deepagents.backends import FilesystemBackend
from deepagents.backends.protocol import ExecuteResponse, SandboxBackendProtocol

from app.core.config import (
    BACKEND_DIR,
    SANDBOX_LOCAL_IMAGE,
    SANDBOX_REGISTRY_IMAGE,
    settings,
)

log = logging.getLogger(__name__)

SANDBOX_DIR = BACKEND_DIR / "sandbox"
DEFAULT_TIMEOUT = 120
MAX_OUTPUT_BYTES = 100_000

# Wrapper run as the exec entry: $$ is the process-group leader (each docker
# exec starts its own session), so `kill -9 -PID` reaps the whole tree. The
# command and token arrive as positional args, never interpolated.
_EXEC_WRAPPER = (
    'echo $$ > "/tmp/.gantry-$1.pid"; sh -c "$2"; rc=$?; '
    'rm -f "/tmp/.gantry-$1.pid"; exit $rc'
)
_KILL_WRAPPER = (
    'p="/tmp/.gantry-$1.pid"; [ -f "$p" ] && kill -9 -"$(cat "$p")" 2>/dev/null; '
    'rm -f "$p"; exit 0'
)

# runc cannot fork the exec init when the pids cgroup is full (leaked background
# servers). The command never ran, so restart + retry once is safe. Match only
# fork-failure signatures, never ordinary command errors. Compared lowercase:
# runc reports "Resource temporarily unavailable" with a capital R.
_EXEC_INFRA_MARKERS = (
    "procready not received",
    "resource temporarily unavailable",
)


def _docker(*args: str, timeout: int = 60) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["docker", *args], capture_output=True, text=True, timeout=timeout
    )


class DockerSandbox(FilesystemBackend, SandboxBackendProtocol):
    """Per-user long-lived container for execute(); file tools stay on the host.

    Every conversation of the user shares the container: a conversation's
    workdir only selects the directory ``docker exec`` starts in.
    """

    def __init__(
        self,
        root_dir: str | Path,
        *,
        user_id: int,
        uploads_dir: Path,
        skills_dir: Path,
        network: bool = True,
        workdir: str = "",
        timeout: int = DEFAULT_TIMEOUT,
        max_output_bytes: int = MAX_OUTPUT_BYTES,
    ) -> None:
        super().__init__(root_dir=root_dir, virtual_mode=True, max_file_size_mb=10)
        self._name = f"gantry-sandbox-u{user_id}"
        self._uploads = Path(uploads_dir)
        self._skills = Path(skills_dir)
        self._network = network
        # Where each exec starts: the conversation's workdir inside the mounted
        # workspace. Passed per exec (-w), never baked into the container spec,
        # so conversations bound to different directories share one container.
        self._workdir = f"/workspace/{workdir}" if workdir else "/workspace"
        self._default_timeout = timeout
        self._max_output_bytes = max_output_bytes

    @property
    def id(self) -> str:
        return self._name

    # ---------- container lifecycle ----------

    def _spec(self) -> str:
        """Fingerprint of everything baked into `docker run`; drift → recreate."""
        raw = "|".join(
            str(x)
            for x in (
                settings.sandbox_image,
                self._network,
                settings.sandbox_memory,
                settings.sandbox_cpus,
                settings.sandbox_pids_limit,
                self.cwd,
                self._uploads,
                self._skills,
            )
        )
        return hashlib.sha1(raw.encode()).hexdigest()[:12]

    def _ensure_container(self) -> None:
        spec = self._spec()
        info = _docker(
            "inspect", "-f",
            '{{.State.Running}} {{index .Config.Labels "gantry.spec"}}',
            self._name,
        )
        if info.returncode == 0:
            running, _, current = info.stdout.strip().partition(" ")
            if current == spec:
                if running != "true":
                    _docker("start", self._name)
                return
            _docker("rm", "-f", self._name)  # config changed → rebuild container
        run = _docker(
            "run", "-d", "--name", self._name,
            "--restart", "unless-stopped",
            "--label", f"gantry.spec={spec}",
            "--network", "bridge" if self._network else "none",
            "--memory", settings.sandbox_memory,
            "--cpus", str(settings.sandbox_cpus),
            "--pids-limit", str(settings.sandbox_pids_limit),
            "--cap-drop", "ALL",
            "--security-opt", "no-new-privileges",
            "-v", f"{self.cwd}:/workspace",
            "-v", f"{self._uploads}:/uploads:ro",
            "-v", f"{self._skills}:/skills:ro",
            "-w", "/workspace",
            "-e", "HOME=/root", "-e", "LANG=C.UTF-8",
            settings.sandbox_image, "sleep", "infinity",
        )
        if run.returncode != 0:
            if "already in use" in run.stderr:  # concurrent creation race
                _docker("start", self._name)
            else:
                msg = f"sandbox container failed to start: {run.stderr.strip()}"
                raise RuntimeError(msg)

    # ---------- self-healing ----------

    def _recover_exhausted(self, exit_code: int, output: str) -> bool:
        """Restart the container when exec failed on PID exhaustion (exit 128).

        Returns True if the caller should retry the exec once. Leaked nohup/&
        preview servers accumulate over the container's lifetime; a restart
        reaps them all (workspace is a bind mount, files are untouched).

        The OCI fork-failure message lands on stdout with some Docker CLI
        versions and on stderr with others, so callers pass both streams.
        """
        if exit_code != 128 or not any(
            m in output.lower() for m in _EXEC_INFRA_MARKERS
        ):
            return False
        log.warning("沙箱 %s 进程数耗尽（exec 无法 fork），重启容器后重试", self._name)
        _docker("restart", self._name, timeout=90)
        return True

    # ---------- execution ----------

    def _exec_argv(self, command: str, token: str) -> list[str]:
        return [
            "docker", "exec", "-w", self._workdir, self._name,
            "sh", "-c", _EXEC_WRAPPER, "sh", token, command,
        ]

    def _kill_group(self, token: str) -> None:
        _docker("exec", self._name, "sh", "-c", _KILL_WRAPPER, "sh", token, timeout=15)

    def _combine_output(self, stdout: str, stderr: str) -> tuple[str, bool]:
        """Same output shape as LocalShellBackend (stderr markers, size cap)."""
        parts: list[str] = []
        if stdout:
            parts.append(stdout)
        if stderr:
            parts.extend(f"[stderr] {line}" for line in stderr.strip().split("\n"))
        output = "\n".join(parts) if parts else "<no output>"
        data = output.encode("utf-8")
        if len(data) > self._max_output_bytes:
            clipped = data[: self._max_output_bytes].decode("utf-8", errors="ignore")
            return (
                f"{clipped}\n\n... Output truncated at {self._max_output_bytes} bytes.",
                True,
            )
        return output, False

    def _response(self, stdout: str, stderr: str, exit_code: int) -> ExecuteResponse:
        output, truncated = self._combine_output(stdout, stderr)
        if exit_code != 0:
            output = f"{output.rstrip()}\n\nExit code: {exit_code}"
        return ExecuteResponse(output=output, exit_code=exit_code, truncated=truncated)

    def _timeout_response(
        self, timeout: int, stdout: str = "", stderr: str = ""
    ) -> ExecuteResponse:
        msg = (
            f"Error: Command timed out after {timeout} seconds. "
            "For long-running commands, re-run using the timeout parameter."
        )
        if stdout or stderr:
            partial, _ = self._combine_output(stdout, stderr)
            msg = f"{msg}\n\nOutput before the timeout:\n{partial}"
        return ExecuteResponse(output=msg, exit_code=124)

    def _validated_timeout(self, timeout: int | None) -> int:
        effective = timeout if timeout is not None else self._default_timeout
        if effective <= 0:
            msg = f"timeout must be positive, got {effective}"
            raise ValueError(msg)
        return effective

    def execute(self, command: str, *, timeout: int | None = None) -> ExecuteResponse:
        """Sync entry point required by SandboxBackendProtocol.

        The agent runtime is fully async and goes through ``aexecute``; this
        wrapper serves synchronous callers (no running event loop).
        """
        return asyncio.run(self.aexecute(command, timeout=timeout))

    async def aexecute(
        self, command: str, *, timeout: int | None = None
    ) -> ExecuteResponse:
        if not command or not isinstance(command, str):
            return ExecuteResponse(
                output="Error: Command must be a non-empty string.", exit_code=1
            )
        effective = self._validated_timeout(timeout)
        token = uuid.uuid4().hex
        try:
            await asyncio.to_thread(self._ensure_container)
            proc = await asyncio.create_subprocess_exec(
                *self._exec_argv(command, token),
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                stdin=asyncio.subprocess.DEVNULL,
            )
        except Exception as e:  # noqa: BLE001
            return ExecuteResponse(
                output=f"Error executing command ({type(e).__name__}): {e}", exit_code=1
            )
        try:
            stdout, stderr = await asyncio.wait_for(proc.communicate(), effective)
            combined = (stdout + stderr).decode(errors="replace")
            if await asyncio.to_thread(
                self._recover_exhausted, proc.returncode, combined
            ):
                proc = await asyncio.create_subprocess_exec(
                    *self._exec_argv(command, token),
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                    stdin=asyncio.subprocess.DEVNULL,
                )
                stdout, stderr = await asyncio.wait_for(proc.communicate(), effective)
        except asyncio.TimeoutError:
            out, err = await self._reap(proc, token)
            return self._timeout_response(effective, out, err)
        except asyncio.CancelledError:
            await self._reap(proc, token)
            raise
        return self._response(
            stdout.decode(errors="replace"), stderr.decode(errors="replace"),
            proc.returncode,
        )

    async def _reap(
        self, proc: asyncio.subprocess.Process, token: str
    ) -> tuple[str, str]:
        """Kill the docker client and the container-side process group."""
        if proc.returncode is None:
            try:
                proc.kill()
            except ProcessLookupError:  # exited between check and kill
                pass
        stdout, stderr = await proc.communicate()
        await asyncio.to_thread(self._kill_group, token)
        return stdout.decode(errors="replace"), stderr.decode(errors="replace")


# ---------- image / availability management ----------

_ready = False
_last_failure: float | None = None
_lock = asyncio.Lock()
_RETRY_COOLDOWN = 60.0


def _prepare_image() -> bool:
    version = _docker("version", "--format", "{{.Server.Version}}")
    if version.returncode != 0:
        log.warning("Docker 不可用，execute 回退本机执行：%s", version.stderr.strip())
        return False
    image = settings.sandbox_image
    if _docker("image", "inspect", image).returncode == 0:
        return True
    # Prebuilt distribution: pull first. The purely-local build tag skips the
    # pointless registry round-trip and goes straight to the build below.
    if image != SANDBOX_LOCAL_IMAGE:
        log.info("拉取沙箱镜像 %s ...", image)
        pull = _docker("pull", image, timeout=900)
        if pull.returncode == 0:
            return True
        if image != SANDBOX_REGISTRY_IMAGE:
            log.warning(
                "沙箱镜像 %s 拉取失败，execute 回退本机执行：%s",
                image, pull.stderr.strip()[-2000:],
            )
            return False
        log.warning("预构建镜像拉取失败，回退本地构建（需可访问 Docker Hub 与 apt 源）")
    log.info("本地构建沙箱镜像 %s（约需 1-2 分钟）...", image)
    build = _docker(
        "build", "-t", image,
        "--build-arg", f"APT_MIRROR={settings.sandbox_apt_mirror}",
        str(SANDBOX_DIR), timeout=900,
    )
    if build.returncode != 0:
        log.warning(
            "沙箱镜像构建失败，execute 回退本机执行：%s", build.stderr.strip()[-2000:]
        )
        return False
    log.info("沙箱镜像 %s 构建完成", image)
    return True


async def ensure_sandbox_ready() -> bool:
    """Docker reachable + sandbox image present (auto-built on first use).

    Success is cached for the process lifetime; failures retry after a short
    cooldown so a temporarily unavailable daemon does not stall every build.
    """
    global _ready, _last_failure
    if _ready:
        return True
    if _last_failure is not None and time.monotonic() - _last_failure < _RETRY_COOLDOWN:
        return False
    async with _lock:
        if _ready:
            return True
        if _last_failure is not None and time.monotonic() - _last_failure < _RETRY_COOLDOWN:
            return False
        try:
            ok = await asyncio.to_thread(_prepare_image)
        except Exception:  # noqa: BLE001  # docker CLI missing / build timeout
            log.warning("沙箱环境准备失败，execute 回退本机执行", exc_info=True)
            ok = False
        if ok:
            _ready = True
        else:
            _last_failure = time.monotonic()
        return ok