"""Local mode: hashed embeddings and the extractive answerer, no services needed."""

import math

from app.services.local import ExtractiveAnswerer, HashingEmbedder
from app.services.types import Retrieved


def _cos(a, b):
    return sum(x * y for x, y in zip(a, b))


def test_vectors_are_unit_length_and_sized_for_the_column():
    vec = HashingEmbedder().embed_query("Quarterly revenue grew in Manila")
    assert len(vec) == 1024
    assert math.isclose(sum(v * v for v in vec), 1.0, rel_tol=1e-9)


def test_shared_wording_scores_higher_than_unrelated_text():
    emb = HashingEmbedder()
    q = emb.embed_query("refund policy for damaged items")
    near, far = emb.embed_documents(
        ["Damaged items can be returned for a full refund within 30 days.", "The office closes at six on Fridays."]
    )
    assert _cos(q, near) > _cos(q, far)


def test_empty_text_gives_a_zero_vector_not_an_error():
    assert set(HashingEmbedder().embed_query("the and of")) == {0.0}


def _passage(n, text):
    return Retrieved(chunk_id=n, document_id=1, document_title="Handbook", chunk_index=n, text=text, score=0.5)


def test_answer_quotes_matching_sentences_with_valid_citations():
    passages = [
        _passage(0, "Staff get 15 days of annual leave. Leave requests go to the line manager."),
        _passage(1, "Parking is free for visitors. Annual leave carries over up to five days."),
    ]
    out = ExtractiveAnswerer().answer("How many days of annual leave?", passages)
    assert out.grounded
    assert "15 days of annual leave" in out.text
    assert {c.marker for c in out.citations} <= {1, 2}
    assert all(f"[{c.marker}]" in out.text for c in out.citations)


def test_no_overlap_means_no_answer_rather_than_a_guess():
    out = ExtractiveAnswerer().answer("What is the CEO's salary?", [_passage(0, "Parking is free for visitors.")])
    assert not out.grounded
    assert out.citations == []


def test_no_passages_is_reported_plainly():
    out = ExtractiveAnswerer().answer("Anything?", [])
    assert not out.grounded


def test_code_blocks_and_headings_are_not_quoted():
    text = "# Setup\n\nEmbeddings are stored in PostgreSQL with pgvector.\n\n```sh\ncurl -d '{\"question\":\"Where are embeddings stored?\"}'\n```"
    out = ExtractiveAnswerer().answer("Where are embeddings stored?", [_passage(0, text)])
    assert out.text == "Embeddings are stored in PostgreSQL with pgvector. [1]"


def test_sentences_repeated_by_chunk_overlap_are_quoted_once():
    same = "Invoices are due within 30 days of issue."
    out = ExtractiveAnswerer().answer("When are invoices due?", [_passage(0, same), _passage(1, same)])
    assert out.text.count(same) == 1


def test_a_chunk_that_starts_inside_a_code_block_skips_the_code():
    text = "0/ask \\\n  -H 'Content-Type: application/json'\n```\n\nThe API answers in under a second for small files."
    out = ExtractiveAnswerer().answer("How fast does the API answer?", [_passage(0, text)])
    assert out.text == "The API answers in under a second for small files. [1]"
