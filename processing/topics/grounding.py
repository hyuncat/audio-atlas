"""Check whether generated search descriptions are supported by the speaker's own words."""
import json
import platform
import re
from collections import Counter, defaultdict
from functools import lru_cache
from pathlib import Path
from urllib.request import urlopen

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

from processing.storage.files import write_atomic
from processing.topics.labels import digest

MODEL = "cross-encoder/nli-deberta-v3-xsmall"
REVISION = "a150876415327c80daeff35ca6f68f5ed8cf5c24"


VERIFIER = f"{MODEL}@{REVISION}/two-premises-0.45-v1"


def supported_descriptions(descriptions: dict, directory: Path, db):
    def asset(name):
        path = directory / REVISION / name
        if not path.exists():
            path.parent.mkdir(parents=True, exist_ok=True)
            with urlopen(f"https://huggingface.co/{MODEL}/resolve/{REVISION}/{name}", timeout=120) as response:
                write_atomic(path, response.read())
        return str(path)

    @lru_cache(maxsize=1)
    def load():
        arm = platform.machine().lower() in {"arm64", "aarch64"}
        weights = "model_qint8_arm64.onnx" if arm else "model_quint8_avx2.onnx"
        options = ort.SessionOptions()
        options.intra_op_num_threads = 2
        session = ort.InferenceSession(asset("onnx/" + weights), options, providers=["CPUExecutionProvider"])
        tokenizer = Tokenizer.from_file(asset("tokenizer.json"))
        tokenizer.enable_truncation(max_length=512)
        entailment = json.loads(Path(asset("config.json")).read_text())["label2id"]["entailment"]

        return session, tokenizer, entailment

    @lru_cache(maxsize=None)
    def supported(text, action):
        key = (VERIFIER, digest(text), action)
        cached = db.execute("SELECT supported FROM verification_results WHERE verifier=? AND text_hash=? AND action=?", key).fetchone()
        if cached:
            return bool(cached[0])
        session, tokenizer, entailment = load()
        premise = re.sub(r"\b(?:um|uh)\s+", "", text, flags=re.I).strip() or text
        predicate = re.sub(r"\b(?:oneself|himself|herself|themself)\b", "themselves", action, flags=re.I)
        hypothesis = f"The speaker is {predicate.rstrip('.')}."
        # Test the utterance both directly and as reported speech. This avoids relying
        # on the first-person/third-person change alone when interpreting a quotation.
        probabilities = []
        for wording in (premise, f'A person says, "{premise}."'):
            tokens = tokenizer.encode(wording, hypothesis)
            feed = {"input_ids": np.array([tokens.ids], dtype=np.int64),
                    "attention_mask": np.array([tokens.attention_mask], dtype=np.int64)}
            logits = session.run(None, feed)[0][0]
            probs = np.exp(logits - logits.max())
            probabilities.append(probs[entailment] / probs.sum())
        result = float(np.sqrt(probabilities[0] * probabilities[1])) >= 0.45
        with db:
            db.execute("INSERT OR IGNORE INTO verification_results VALUES (?,?,?,?)", (*key, result))
        return result

    actions = defaultdict(Counter)
    for desc in descriptions.values():
        actions[desc["label"].casefold()][desc["action"].casefold()] += 1
    result = {}
    for text, desc in descriptions.items():
        action = desc["action"]
        if not supported(text, action):
            result[text] = {}
            continue
        result[text] = {"action": action}
        # Where a recurring label has a conventional description, check that too.
        # The speaker may have requested the activity from someone else.
        typical, count = actions[desc["label"].casefold()].most_common(1)[0]
        if count < 2 or supported(text, typical):
            result[text]["label"] = desc["label"]
    return result
