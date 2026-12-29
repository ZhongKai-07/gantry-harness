"""MCP server management: CRUD + connectivity test."""

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.deps import get_current_user, require_admin
from app.db import get_db
from app.models import McpServer, Role, User
from app.schemas import (
    McpConnectionTest,
    McpServerCreate,
    McpServerOut,
    McpServerUpdate,
    McpTestResult,
    McpToolsResult,
)
from app.services.mcp import fetch_tools, test_connection, validate_config

router = APIRouter(prefix="/mcp-servers", tags=["mcp"])


def _validate(transport: str, config: dict) -> None:
    try:
        validate_config(transport, config)
    except ValueError as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, str(exc))


async def _get_or_404(db: AsyncSession, server_id: int) -> McpServer:
    server = await db.get(McpServer, server_id)
    if server is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "MCP 服务不存在")
    return server


def _masked_config(config: dict) -> dict:
    """headers often carry credentials; hide their values from members."""
    out = dict(config)
    if isinstance(out.get("headers"), dict):
        out["headers"] = {k: "****" for k in out["headers"]}
    return out


@router.get("", response_model=list[McpServerOut])
async def list_servers(
    db: AsyncSession = Depends(get_db), user: User = Depends(get_current_user)
):
    servers = (await db.scalars(select(McpServer).order_by(McpServer.name))).all()
    if user.role == Role.ADMIN:
        return servers
    out = []
    for server in servers:
        item = McpServerOut.model_validate(server)
        item.config_json = _masked_config(server.config_json)
        out.append(item)
    return out


@router.post("/test-config", response_model=McpTestResult)
async def test_config(
    body: McpConnectionTest, _: User = Depends(require_admin)
):
    """Test a not-yet-saved config from the create/edit dialog."""
    return await test_connection(body.transport, body.config_json)


@router.post("", response_model=McpServerOut, status_code=201)
async def create_server(
    body: McpServerCreate,
    db: AsyncSession = Depends(get_db),
    admin: User = Depends(require_admin),
):
    _validate(body.transport, body.config_json)
    exists = await db.scalar(select(McpServer).where(McpServer.name == body.name))
    if exists is not None:
        raise HTTPException(status.HTTP_409_CONFLICT, "同名 MCP 服务已存在")
    server = McpServer(
        name=body.name,
        transport=body.transport,
        config_json=body.config_json,
        enabled=body.enabled,
        created_by=admin.id,
    )
    db.add(server)
    await db.commit()
    await db.refresh(server)
    return server


@router.patch("/{server_id}", response_model=McpServerOut)
async def update_server(
    server_id: int,
    body: McpServerUpdate,
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_admin),
):
    server = await _get_or_404(db, server_id)
    data = body.model_dump(exclude_unset=True)
    transport = data.get("transport", server.transport)
    config = data.get("config_json", server.config_json)
    if "transport" in data or "config_json" in data:
        _validate(transport, config)
    for field, value in data.items():
        setattr(server, field, value)
    await db.commit()
    await db.refresh(server)
    return server


@router.delete("/{server_id}", status_code=204)
async def delete_server(
    server_id: int,
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_admin),
):
    server = await _get_or_404(db, server_id)
    await db.delete(server)
    await db.commit()


@router.post("/{server_id}/test", response_model=McpTestResult)
async def test_server(
    server_id: int,
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_admin),
):
    server = await _get_or_404(db, server_id)
    return await test_connection(server.transport, server.config_json)


@router.get("/{server_id}/tools", response_model=McpToolsResult)
async def server_tools(
    server_id: int,
    db: AsyncSession = Depends(get_db),
    _: User = Depends(get_current_user),
):
    """Live probe with full tool metadata; also serves as the status check.
    Tools are injected into every chat, so listing them is open to members."""
    server = await _get_or_404(db, server_id)
    return await fetch_tools(server.transport, server.config_json)