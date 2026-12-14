"""Precompute normalized Model2Vec embeddings for transcripts and AMI topic labels."""
import re
from functools import lru_cache
from pathlib import Path

import numpy as np
from tokenizers import Tokenizer

from processing.topics.grounding import VERIFIER, supported_descriptions
from processing.topics.labels import label_passages

STOP_WORDS = set("""
a an the and or but as at by for from in of on to with up
i me my we our you your he him she her it its they their them this that these those
who what which when where how why do did does has have had is was are were be been
will can could would should there then so um uh hmm mm oh ah okay yeah well right
just know actually really re ll s m t ve d
""".split())


def build_topic_index(rows: list[dict], db, verifier_dir: Path, *, model: Path, allow_text_only=False):
    tokenizer = Tokenizer.from_file(str(model / "tokenizer.json"))
    weights = np.fromfile(model / "potion-2m.i8", dtype=np.int8).reshape(-1, 64)
    unknown = tokenizer.token_to_id("[UNK]")
    texts = [r["text"] for r in rows if r["topicEvidence"]]
    metadata, labels = None, {}
    if texts:
        metadata, labels = label_passages(texts, db, allow_text_only=allow_text_only)
        if labels:
            labels = supported_descriptions(labels, verifier_dir, db)
    vectors = []

    @lru_cache(maxsize=None)
    def encode(text):
        ids = [i for i in tokenizer.encode(text, add_special_tokens=False).ids if i != unknown]
        vector = weights[ids].sum(axis=0, dtype=np.float64)
        vector /= np.linalg.norm(vector) or 1
        vectors.append(vector.astype("<f4"))
        return len(vectors) - 1

    entries = {}
    for row in rows:
        if row["topicEvidence"]:
            words = re.findall(r"[^\W_]+", row["text"].lower())
            words = [word for word in words if word not in STOP_WORDS]
            text = " ".join(words)
        elif row["topic"]:
            text = row["topic"]
        else:
            continue
        entry = {"words": len(text.split()), "vector": encode(text)}
        if row["topicEvidence"]:
            description = labels.get(row["text"], {})
            for field, value in description.items():
                entry[field] = value
                entry[field + "Vector"] = encode(value)
        entries[row["id"]] = entry
    index = {"labeler": metadata, "verifier": VERIFIER, "encoder": "minishlab/potion-base-2M", "dimensions": 64,
             "stopWords": sorted(STOP_WORDS), "vectors": vectors, "entries": entries}
    return index
