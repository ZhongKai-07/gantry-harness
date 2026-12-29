"""Skill management: zip install (replace on same name), toggle, delete."""

import asyncio

from fastapi import APIRouter, Depends, HTTPException, UploadFile, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.deps import get_current_user, require_admin
from app.db import get_db
from app.models import Skill, User
from app.schemas import SkillContentOut, SkillOut
from app.services.skills import (
    install_skill_zip,
    read_skill_md,
    remove_skill_files,
    sync_enabled_view,
)

router = APIRouter(prefix="/skills", tags=["skills"])


async def _sync_view(db: AsyncSession) -> None:
    names = (
        await db.scalars(select(Skill.name).where(Skill.enabled.is_(True)))
    ).all()
    # copytree/rmtree are blocking IO; keep the event loop free.
    await asyncio.to_thread(sync_enabled_view, list(names))


@router.get("", response_model=list[SkillOut])
async def list_skills(
    db: AsyncSession = Depends(get_db), _: User = Depends(get_current_user)
):
    return (await db.scalars(select(Skill).order_by(Skill.name))).all()


@router.post("", response_model=SkillOut, status_code=201)
async def upload_skill(
    file: UploadFile,
    db: AsyncSession = Depends(get_db),
    admin: User = Depends(require_admin),
):
    if not (file.filename or "").lower().endswith(".zip"):
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "请上传 .zip 压缩包")
    name, description = await asyncio.to_thread(
        install_skill_zip, file.filename or "skill.zip", await file.read()
    )

    skill = await db.scalar(select(Skill).where(Skill.name == name))
    if skill is None:
        skill = Skill(name=name, description=description, created_by=admin.id)
        db.add(skill)
    else:
        skill.description = description  # same name -> replace
    await db.commit()
    await db.refresh(skill)
    await _sync_view(db)
    return skill


@router.get("/{skill_id}/content", response_model=SkillContentOut)
async def get_skill_content(
    skill_id: int,
    db: AsyncSession = Depends(get_db),
    _: User = Depends(get_current_user),
):
    skill = await db.get(Skill, skill_id)
    if skill is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Skill 不存在")
    meta, content = await asyncio.to_thread(read_skill_md, skill.name)
    return SkillContentOut(meta=meta, content=content)


@router.patch("/{skill_id}", response_model=SkillOut)
async def toggle_skill(
    skill_id: int,
    enabled: bool,
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_admin),
):
    skill = await db.get(Skill, skill_id)
    if skill is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Skill 不存在")
    skill.enabled = enabled
    await db.commit()
    await db.refresh(skill)
    await _sync_view(db)
    return skill


@router.delete("/{skill_id}", status_code=204)
async def delete_skill(
    skill_id: int,
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_admin),
):
    skill = await db.get(Skill, skill_id)
    if skill is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Skill 不存在")
    await asyncio.to_thread(remove_skill_files, skill.name)
    await db.delete(skill)
    await db.commit()
    await _sync_view(db)