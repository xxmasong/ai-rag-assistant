"""Local mode: embeddings and answers with no external service and no key.

``HashingEmbedder`` maps words and word pairs into a fixed-size vector with the
hashing trick, so similar wording lands close together. It is lexical, not
semantic: it will not match "car" to "automobile". It exists so the service runs
end to end on a laptop, and so the retrieval and citation code paths can be
exercised without spending money.

``ExtractiveAnswerer`` builds the answer from the retrieved passages themselves:
it picks the sentences that share the most terms with the question and cites the
passage each came from. Nothing is generated, so nothing can be made up.
"""

from __future__ import annotations

import hashlib
import math
import re
from collections import Counter
from typing import Sequence

from app.services.answerer import Answer, Answerer
from app.services.types import Retrieved

_WORD = re.compile(r"[a-z0-9]+(?:[.'-][a-z0-9]+)*")
_SENTENCE = re.compile(r"(?<=[.!?])\s+(?=[A-Z0-9\"'(])")
_FENCE = re.compile(r"```.*?(```|$)", re.S)
_NOT_PROSE = re.compile(r"^\s*(#|\||[-*+]\s*$|>|\$|curl\b|[{}\[\]]|-[A-Za-z]\b)|\\\s*$")


def sentences(text: str) -> list[str]:
    """Prose sentences only: code blocks, headings and table rows are skipped."""
    # A chunk can start inside a code block; an odd fence count means it did.
    if text.count("```") % 2:
        text = text.split("```", 1)[1]
    out = []
    for block in re.split(r"\n\s*\n", _FENCE.sub("\n\n", text)):
        lines = [line for line in block.splitlines() if not _NOT_PROSE.match(line)]
        prose = " ".join(" ".join(lines).split())
        out.extend(part for part in _SENTENCE.split(prose) if 20 <= len(part) <= 500)
    return out

# Words too common to say anything about relevance.
STOPWORDS = frozenset(
    """a an and are as at be been but by can could did do does for from had has have how i if in into is it
    its may might more most must no not of on or our shall should so such than that the their them then there
    these they this those to was we were what when where which while who whom why will with would you your""".split()
)


def terms(text: str) -> list[str]:
    return [w for w in _WORD.findall(text.lower()) if w not in STOPWORDS and len(w) > 1]


class HashingEmbedder:
    """Signed feature hashing over unigrams and bigrams, L2-normalised."""

    def __init__(self, dimensions: int = 1024) -> None:
        self._dims = dimensions

    def _vector(self, text: str) -> list[float]:
        words = terms(text)
        features = Counter(words)
        features.update(f"{a} {b}" for a, b in zip(words, words[1:]))
        vec = [0.0] * self._dims
        for feature, count in features.items():
            digest = hashlib.blake2b(feature.encode(), digest_size=8).digest()
            index = int.from_bytes(digest[:4], "little") % self._dims
            sign = 1.0 if digest[4] & 1 else -1.0
            vec[index] += sign * (1.0 + math.log(count))  # sublinear term frequency
        norm = math.sqrt(sum(v * v for v in vec))
        return [v / norm for v in vec] if norm else vec

    def embed_documents(self, texts: Sequence[str]) -> list[list[float]]:
        return [self._vector(t) for t in texts]

    def embed_query(self, text: str) -> list[float]:
        return self._vector(text)


class ExtractiveAnswerer(Answerer):
    """Answers with the passages' own sentences, each cited with ``[n]``."""

    def __init__(self, *, max_sentences: int = 3) -> None:
        super().__init__(client=None, model="extractive")
        self._max = max_sentences

    def answer(self, question: str, passages: Sequence[Retrieved]) -> Answer:
        if not passages:
            return Answer(
                text="No indexed passage matches that question, so there is nothing to answer from.",
                grounded=False,
            )

        wanted = set(terms(question))
        scored: list[tuple[float, int, int, str]] = []
        seen: set[str] = set()
        for n, passage in enumerate(passages, start=1):
            for position, sentence in enumerate(sentences(passage.text)):
                # Overlapping chunks repeat sentences; quote each one once.
                if sentence in seen:
                    continue
                seen.add(sentence)
                found = wanted & set(terms(sentence))
                if not found:
                    continue
                # Reward covering more of the question; prefer higher-ranked passages.
                score = len(found) / len(wanted) + 0.05 / n
                scored.append((score, n, position, sentence))

        if not scored:
            return Answer(
                text="The closest passages do not contain the words in that question, so there is no answer to quote.",
                grounded=False,
            )

        best = sorted(scored, key=lambda s: -s[0])[: self._max]
        best.sort(key=lambda s: (s[1], s[2]))  # read in document order
        text = " ".join(f"{sentence} [{n}]" for _, n, _, sentence in best)
        citations, text = self._resolve_citations(text, passages)
        return Answer(text=text, citations=citations, grounded=bool(citations), usage={"mode": "local"})
