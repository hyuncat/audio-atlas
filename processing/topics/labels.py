"""Generate a searchable description of each distinct transcript with local Ollama."""
import hashlib
import json
from pathlib import Path
from urllib.request import Request, urlopen

MODEL = "llama3.1:8b"
OLLAMA = "http://127.0.0.1:11434/api"
PROMPT = """Index one quoted utterance from a meeting for open-ended passage retrieval.
Output two short phrases:
- label: the conventional noun phrase for the main social act, or the concrete topic if substantive.
- action: a gerund phrase describing what this speaker is doing and what they say about the subject.
Keep track of who does what. Asking someone to act is a request. It is a different act from performing the requested action. Keep the key object or role in the action. Do not infer anything outside the quotation.
Examples:
"I'll get that ready before Monday." -> {"label":"deadline commitment","action":"promising to finish by Monday"}
"Could you give us an update?" -> {"label":"progress update request","action":"asking a colleague for a status report"}
"I'm Alex, the facilitator." -> {"label":"self-introduction","action":"introducing oneself by name and role"}
"Let's make the cover waterproof." -> {"label":"waterproof product housing","action":"proposing a case that protects the device from water"}"""
SCHEMA = {"type": "object", "required": ["label", "action"], "additionalProperties": False,
          "properties": {field: {"type": "string"} for field in ("label", "action")}}


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def request(route, payload=None):
    body = json.dumps(payload).encode() if payload is not None else None
    req = Request(f"{OLLAMA}/{route}", data=body, headers={"Content-Type": "application/json"})
    with urlopen(req, timeout=120) as response:
        return json.load(response)


def describe(text):
    response = request("chat", {"model": MODEL, "stream": False, "options": {"temperature": 0},
        "messages": [{"role": "system", "content": PROMPT}, {"role": "user", "content": text}],
        "format": SCHEMA})
    description = json.loads(response["message"]["content"])
    if any(not isinstance(description.get(k), str) or not 0 < len(description[k].strip()) <= 240
           for k in SCHEMA["required"]):
        raise ValueError(f"No usable description for transcript {digest(text)[:12]}")
    return {k: description[k].strip() for k in SCHEMA["required"]}


def import_legacy_labels(db, path: Path):
    if not path.exists():
        return
    data = path.read_bytes()
    fingerprint = hashlib.sha256(data).hexdigest()
    if db.execute("SELECT 1 FROM imported_label_caches WHERE sha256=?", (fingerprint,)).fetchone():
        return
    cache = json.loads(data)
    meta = cache["metadata"]
    with db:
        db.executemany("INSERT OR IGNORE INTO semantic_labels VALUES (?,?,?,?,?,?)",
                       ((meta["model"], meta["digest"], meta["prompt"], key, value["label"], value["action"])
                        for key, value in cache["labels"].items()))
        db.execute("INSERT OR IGNORE INTO imported_label_caches VALUES (?)", (fingerprint,))


def label_passages(texts, db, *, allow_text_only=False):
    texts = list(dict.fromkeys(texts))
    prompt = digest(PROMPT)

    def cached(revision):
        labels = {}
        for text in texts:
            row = db.execute("""SELECT label, action FROM semantic_labels
                WHERE model=? AND model_digest=? AND prompt_hash=? AND text_hash=?""",
                (MODEL, revision, prompt, digest(text))).fetchone()
            if row:
                labels[text] = dict(label=row[0], action=row[1])
        return labels

    previous = db.execute("""SELECT model_digest FROM semantic_labels
        WHERE model=? AND prompt_hash=? ORDER BY rowid DESC LIMIT 1""", (MODEL, prompt)).fetchone()
    revision = previous[0] if previous else None
    labels = cached(revision) if previous else {}
    try:
        if len(labels) < len(texts):
            model = next((m for m in request("tags")["models"] if m["name"] == MODEL), None)
            if not model:
                raise ValueError(f"Install {MODEL} in local Ollama to label new transcripts")
            if model["digest"] != revision:
                revision = model["digest"]
                labels = cached(revision)
            missing = [text for text in texts if text not in labels]
            for count, text in enumerate(missing, 1):
                desc = describe(text)
                with db:
                    db.execute("INSERT OR IGNORE INTO semantic_labels VALUES (?,?,?,?,?,?)",
                               (MODEL, revision, prompt, digest(text), desc["label"], desc["action"]))
                labels[text] = desc
                if count % 20 == 0 or count == len(missing):
                    print(f"Labeled {count}/{len(missing)} new transcripts", flush=True)
    except (OSError, ValueError) as exc:
        if not allow_text_only:
            raise
        print(f"Topic descriptions unavailable ({exc}). Using cached labels and transcript text.", flush=True)
    metadata = {"model": MODEL, "digest": revision, "prompt": prompt} if revision else None
    return metadata, {text: labels[text] for text in texts if text in labels}
