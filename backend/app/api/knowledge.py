"""Knowledge base endpoints: per-user RAG storage, ingest and retrieval.

Bases are file-backed (see services.knowledge); app.db is only read to
resolve the admin-managed default embedding model. Creating / renaming /
deleting a base bumps the owner's agent cache version because the search
tool's prompt section is baked in at build time.

Demo mode: creating and renaming are refused here as a server-side backstop
(the page disables the entry points); upload / delete / reindex remain
frontend-only restrictions, matching the other demo-mode pages.
"""

import asyncio

from fastapi import APIRouter, Depends, HTTPException, UploadFile, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.agent.factory import AgentFactory
from app.core.config import settings
from app.core.deps import get_agent_factory, get_current_user
from app.db import get_db
from app.models import User
from app.schemas import (
    KnowledgeBaseCreate,
    KnowledgeBaseDetailOut,
    KnowledgeBaseOut,
    KnowledgeBaseUpdate,
    KnowledgeDocOut,
    KnowledgeSearchRequest,
    KnowledgeSearchResult,
)
from app.services import knowledge as kb

router = APIRouter(prefix="/knowledge", tags=["knowledge"])


def _base_out(meta: dict, config, with_docs: bool = False):
    docs = meta.get("documents", [])
    data = {
        "id": meta["id"],
        "name": meta["name"],
        "description": meta.get("description", ""),
        "doc_count": len(docs),
        "chunk_count": sum(d.get("chunks", 0) for d in docs),
        "graph_enabled": meta.get("graph_enabled") is True,
        "triple_count": sum(d.get("triples", 0) for d in docs),
        "embedding_model": (meta.get("embedding") or {}).get("model_name", ""),
        "needs_reindex": not kb.identity_matches(meta, config),
        "created_at": meta["created_at"],
        "updated_at": meta["updated_at"],
    }
    if with_docs:
        data["documents"] = [KnowledgeDocOut(**d) for d in docs]
        return KnowledgeBaseDetailOut(**data)
    return KnowledgeBaseOut(**data)


@router.get("", response_model=list[KnowledgeBaseOut])
async def list_bases(
    user: User = Depends(get_current_user), db: AsyncSession = Depends(get_db)
):
    config = await kb.get_embedding_config(db)
    # Meta scans are sync file IO; keep them off the event loop.
    metas = await asyncio.to_thread(kb.list_bases, user.id)
    return [_base_out(m, config) for m in metas]


@router.post("", response_model=KnowledgeBaseOut, status_code=201)
async def create_base(
    body: KnowledgeBaseCreate,
    factory: AgentFactory = Depends(get_agent_factory),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    if settings.demo_mode:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "演示模式下不支持创建知识库")
    meta = await kb.create_base(
        db,
        user.id,
        body.name.strip(),
        body.description.strip(),
        graph_enabled=body.graph_enabled,
    )
    factory.bump_knowledge(user.id)
    return _base_out(meta, await kb.get_embedding_config(db))


@router.get("/{kb_id}", response_model=KnowledgeBaseDetailOut)
async def get_base(
    kb_id: str,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    meta = await asyncio.to_thread(kb.load_base, user.id, kb_id)
    return _base_out(meta, await kb.get_embedding_config(db), with_docs=True)


@router.patch("/{kb_id}", response_model=KnowledgeBaseOut)
async def update_base(
    kb_id: str,
    body: KnowledgeBaseUpdate,
    factory: AgentFactory = Depends(get_agent_factory),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    # No rename UI exists; this only closes direct API calls that would let a
    # demo visitor deface the shared bases (e.g. the name of an existing one).
    if settings.demo_mode:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "演示模式下不支持修改知识库")
    meta = await kb.update_base(
        db,
        user.id,
        kb_id,
        body.name.strip() if body.name is not None else None,
        body.description.strip() if body.description is not None else None,
        graph_enabled=body.graph_enabled,
    )
    factory.bump_knowledge(user.id)
    return _base_out(meta, await kb.get_embedding_config(db))


@router.delete("/{kb_id}", status_code=204)
async def delete_base(
    kb_id: str,
    factory: AgentFactory = Depends(get_agent_factory),
    user: User = Depends(get_current_user),
):
    await kb.delete_base(user.id, kb_id)
    factory.bump_knowledge(user.id)


@router.post("/{kb_id}/documents", response_model=KnowledgeDocOut, status_code=201)
async def upload_document(
    kb_id: str,
    file: UploadFile,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    return await kb.add_document(db, user.id, kb_id, file)


@router.delete("/{kb_id}/documents/{doc_id}", status_code=204)
async def delete_document(
    kb_id: str,
    doc_id: str,
    user: User = Depends(get_current_user),
):
    await kb.delete_document(user.id, kb_id, doc_id)


@router.post("/{kb_id}/reindex", status_code=202)
async def reindex_base(
    kb_id: str,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    await kb.reindex_base(db, user.id, kb_id)
    return {"status": "indexing"}


@router.post("/{kb_id}/search", response_model=KnowledgeSearchResult)
async def search_base(
    kb_id: str,
    body: KnowledgeSearchRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    meta = await asyncio.to_thread(kb.load_base, user.id, kb_id)
    hits, notes = await kb.search(db, user.id, body.query, kb_name=meta["name"], k=body.k)
    return KnowledgeSearchResult(hits=hits, notes=notes)
