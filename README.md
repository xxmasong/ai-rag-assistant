
# RAG Assistant

Upload a document, ask a question and inspect the passages cited in the answer. Each citation includes the document title, chunk index and an excerpt so you can check the wording yourself.

## Ask about this README

Start PostgreSQL with pgvector and install the Python dependencies in a virtual environment.

```sh
docker compose up -d db
python -m pip install -r requirements.txt
cp .env.example .env
```

Set `ANTHROPIC_API_KEY` and `VOYAGE_API_KEY` in `.env`. Check that the configured models are available to your accounts. Once the database is ready, run `uvicorn app.main:app --reload`. The app creates its schema on startup.

From another terminal in the repository root, upload this file and wait for the document ID and chunk count.

```sh
curl -F file=@README.md http://localhost:8000/documents
curl http://localhost:8000/ask \
  -H 'Content-Type: application/json' \
  -d '{"question":"Which database stores the document embeddings?"}'
```

You can also try the endpoints at <http://localhost:8000/docs>.

## Reading the response

The app embeds the question with Voyage and searches PostgreSQL for similar passages. It sends numbered passages to Claude, then removes citation markers that don't match any passage it sent. If no valid citation survives, the response reports `grounded: false`.

A valid marker tells you which passage the model cited. You still need to check whether the excerpt supports the claim. Vector search can miss exact identifiers and rare names.

The API has no authentication. Keep it local or put it behind an authenticated gateway.
