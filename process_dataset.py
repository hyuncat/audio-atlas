"""Process AMI and LibriSpeech audio and export the measured clips."""
import argparse
import math
import sqlite3
import sys
from contextlib import closing
from pathlib import Path

from processing import DatasetPipeline, SQLiteCatalog, WorkerPool
from processing.datasets.sources import DATASETS


class DatasetProcessor:
    def __init__(self, project_root: Path | None = None) -> None:
        root = project_root.resolve() if project_root is not None else Path(__file__).resolve().parent
        datasets = root / "resources/datasets"
        models = root / "resources/models"
        results = root / "results"
        self.paths: dict[str, Path] = {
            "project_root": root,
            "models":       models,
            "nisqa_model":  models / "nisqa",
            "results":      results,
            "database":     results / "audio_metadata.sqlite",
            "cache":        root / "work/cache",
            "site":         root / "work/site",
            "ami":          datasets / "ami",
            "librispeech":  datasets / "librispeech/dev-clean",
        }
        self.min_per_dataset: float = 60

    def run(self, argv: list[str] | None = None) -> int:
        parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
        parser.add_argument(
            "--mpd", type=float, metavar="MINUTES", default=self.min_per_dataset,
            help="Maximum minutes per dataset (default: %(default)s)",
        )
        parser.add_argument(
            "--workers", type=int, default=WorkerPool.available_cpus(),
            help="Concurrent processing workers (default: available CPU count)",
        )
        args = parser.parse_args(argv)
        if not math.isfinite(args.mpd) or args.mpd <= 0:
            parser.error("--mpd must be finite and positive")
        if args.workers < 1:
            parser.error("--workers must be positive")

        try:
            # Configure thread limits before importing numerical libraries.
            with WorkerPool.processing_environment():
                return self.process(args.mpd, args.workers)
        except (OSError, ValueError, KeyError, sqlite3.Error, ImportError, RuntimeError) as exc:
            print(f"Catalog error: {exc}", file=sys.stderr)
            return 1

    def process(self, minutes: float, workers: int) -> int:
        from processing.audio.clip_acoustics import ClipAcoustics
        from processing.audio.noisiness import NoisinessEstimator
        from processing.reports import RecordingReports, write_topics

        with closing(SQLiteCatalog(self.paths["database"])) as catalog:
            analyzer = ClipAcoustics(self.paths["models"] / "efficientsed")
            pipeline = DatasetPipeline(
                catalog, estimator=NoisinessEstimator(self.paths["nisqa_model"]),
                acoustics=analyzer, workers=workers, reports=RecordingReports(self.paths, analyzer),
            )

            selections, errors = [], {}
            for key, reader in DATASETS.items():
                print(f"Checking {key} inputs and checkpoints", flush=True)
                try:
                    dataset = reader(self.paths[key])
                    selections.append(pipeline.plan(dataset, seconds=minutes * 60))
                except (OSError, ValueError, RuntimeError) as exc:
                    errors[key] = exc

            pending = sum(len(s.pending) for s in selections)
            clip_summaries = sum(len(s.clip_summaries) for s in selections)
            print(f"Scoring {pending} NISQA windows and summarizing {clip_summaries} search clips "
                  f"from full recordings with up to {workers} workers", flush=True)
            errors.update(pipeline.score(selections))
            self._print_summary(selections)

            # Keep the last complete selection active if any dataset failed.
            if errors:
                for dataset, error in errors.items():
                    print(f"{dataset}: {error}", file=sys.stderr)
                print("Completed windows are checkpointed. Run again to activate the full selection.", file=sys.stderr)
                return 1
            write_topics(catalog, selections, self.paths)
            catalog.activate(selections)

        print(f"Catalog: {self.paths['database']}")
        print(f"Embeddings: {self.paths['results'] / 'embeddings.sqlite'}")
        return 0

    @staticmethod
    def _print_summary(selections) -> None:
        for selection in selections:
            stats = selection.stats
            print(f"{selection.dataset}: {float(stats.seconds) / 60:.2f} min, {stats.recordings} recordings, "
                  f"{stats.skipped_recordings} with cached NISQA scores, {stats.processed_windows} new NISQA windows "
                  f"({stats.unavailable_windows} unscorable), {stats.reused_windows} reused", flush=True)


def main(argv: list[str] | None = None) -> int:
    return DatasetProcessor().run(argv)


if __name__ == "__main__":
    sys.exit(main())
