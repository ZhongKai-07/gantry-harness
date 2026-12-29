"""System settings routes."""

from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.deps import require_admin
from app.db import get_db
from app.models import User
from app.schemas import SecuritySettings, SystemSettingsOut, SystemSettingsUpdate
from app.services.settings import get_registration_open, get_security_settings, set_setting

router = APIRouter(prefix="/settings", tags=["settings"])


@router.get("/public", response_model=SystemSettingsOut)
async def public_settings(db: AsyncSession = Depends(get_db)):
    """Unauthenticated subset needed by the login/register page."""
    return SystemSettingsOut(
        registration_open=await get_registration_open(db),
        demo_mode=settings.demo_mode,
    )


@router.put("", response_model=SystemSettingsOut)
async def update_settings(
    body: SystemSettingsUpdate,
    db: AsyncSession = Depends(get_db),
    admin: User = Depends(require_admin),
):
    if body.registration_open is not None:
        # Demo mode keeps registration closed even if the client submits true.
        value = False if settings.demo_mode else body.registration_open
        await set_setting(db, "registration_open", value, admin.id)
    return SystemSettingsOut(
        registration_open=await get_registration_open(db),
        demo_mode=settings.demo_mode,
    )


@router.get("/security", response_model=SecuritySettings)
async def read_security_settings(
    db: AsyncSession = Depends(get_db), _: User = Depends(require_admin)
):
    return SecuritySettings.model_validate(await get_security_settings(db))


@router.put("/security", response_model=SecuritySettings)
async def update_security_settings(
    body: SecuritySettings,
    db: AsyncSession = Depends(get_db),
    admin: User = Depends(require_admin),
):
    data = body.model_dump()
    # Demo mode keeps the sandbox on even if the client submits false.
    if settings.demo_mode:
        data["sandbox_enabled"] = True
    await set_setting(db, "security_settings", data, admin.id)
    return SecuritySettings.model_validate(data)