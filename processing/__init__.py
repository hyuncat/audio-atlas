"""Public API for configuring, processing and querying audio datasets.

Package modules import their dependencies directly from the defining modules.
Keep these exports independent of the CLI and optional audio and model libraries.
"""
from processing.pipeline import DatasetPipeline
from processing.storage.catalog import SQLiteCatalog
from processing.workers import WorkerPool

__all__ = ["DatasetPipeline", "SQLiteCatalog", "WorkerPool"]
