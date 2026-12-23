"""FastAPI entrypoint: ingest documents, then ask questions against them."""

from __future__ import annotations

from contextlib import asynccontextmanager

from pathlib import Path

from fastapi import Depends, FastAPI, HTTPException, UploadFile, File, Form
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from app.core.config import Settings, get_settings
from app.services.answerer import Answerer
from app.services.chunker import chunk_text
from app.services.embedder import VoyageEmbedder
from app.services.extract import extract_text
from app.services.local import ExtractiveAnswerer, HashingEmbedder
from app.services.store import Store


@asynccontextmanager
async def lifespan(app: FastAPI):
    settings = get_settings()
    store = Store(settings.database_url)
    store.migrate()
    app.state.store = store
    if settings.use_hosted:
        from anthropic import Anthropic

        app.state.embedder = VoyageEmbedder(settings.voyage_api_key, model=settings.embedding_model)
        app.state.answerer = Answerer(
            Anthropic(api_key=settings.anthropic_api_key), model=settings.answer_model
        )
        app.state.mode = "hosted"
    else:
        # Vectors from the two modes are not comparable: re-ingest after switching.
        app.state.embedder = HashingEmbedder()
        app.state.answerer = ExtractiveAnswerer()
        app.state.mode = "local"
    yield


app = FastAPI(
    title="RAG Assistant",
    description="Document question answering with verifiable citations.",
    version="1.0.0",
    lifespan=lifespan,
)


class AskRequest(BaseModel):
    question: str = Field(min_length=3, max_length=2000)
    top_k: int | None = Field(default=None, ge=1, le=50)


class CitationOut(BaseModel):
    marker: int
    document_id: int
    document_title: str
    chunk_index: int
    excerpt: str


class AskResponse(BaseModel):
    answer: str
    mode: str
    grounded: bool
    citations: list[CitationOut]
    passages_considered: int
    usage: dict


STATIC = Path(__file__).resolve().parent / "static"


@app.get("/", include_in_schema=False)
def page() -> FileResponse:
    return FileResponse(STATIC / "index.html")


@app.get("/health")
def health() -> dict:
    return {"status": "ok", "mode": app.state.mode}


@app.get("/documents")
def list_documents() -> list[dict]:
    return app.state.store.list_documents()


@app.post("/documents", status_code=201)
async def ingest(
    file: UploadFile = File(...),
    title: str | None = Form(default=None),
    settings: Settings = Depends(get_settings),
) -> dict:
    raw = await file.read()
    if not raw:
        raise HTTPException(400, "the uploaded file is empty")
    if len(raw) > settings.max_upload_bytes:
        raise HTTPException(
            413, f"file exceeds the {settings.max_upload_bytes // (1024 * 1024)} MB limit"
        )

    try:
        text = extract_text(raw, filename=file.filename or "upload")
    except ValueError as exc:
        raise HTTPException(415, str(exc)) from exc

    chunks = chunk_text(text, chunk_size=settings.chunk_size, overlap=settings.chunk_overlap)
    if not chunks:
        raise HTTPException(422, "no extractable text found in the file")

    embeddings = app.state.embedder.embed_documents([c.text for c in chunks])

    document_id = app.state.store.add_document(
        title=title or file.filename or "untitled",
        source=file.filename,
        metadata={"bytes": len(raw), "content_type": file.content_type},
        chunks=[(c.text, c.index, c.char_start, c.char_end) for c in chunks],
        embeddings=embeddings,
    )

    return {"document_id": document_id, "chunks": len(chunks)}


@app.delete("/documents/{document_id}", status_code=204)
def delete_document(document_id: int) -> None:
    if not app.state.store.delete_document(document_id):
        raise HTTPException(404, "no such document")


@app.post("/ask", response_model=AskResponse)
def ask(request: AskRequest, settings: Settings = Depends(get_settings)) -> AskResponse:
    query_vector = app.state.embedder.embed_query(request.question)

    passages = app.state.store.search(
        query_vector,
        top_k=request.top_k or settings.top_k,
        min_score=settings.min_score if app.state.mode == "hosted" else settings.local_min_score,
    )[: settings.rerank_keep]

    result = app.state.answerer.answer(request.question, passages)

    return AskResponse(
        answer=result.text,
        mode=app.state.mode,
        grounded=result.grounded,
        citations=[CitationOut(**vars(c)) for c in result.citations],
        passages_considered=len(passages),
        usage=result.usage,
    )
