"""Extract queryable features for the example AMI meeting."""
import argparse
import sys
from collections import Counter
from pathlib import Path


def main(argv=None):
    from process_dataset import DatasetProcessor
    from processing.meetings import annotation_archive

    paths = DatasetProcessor().paths
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--wav", type=Path, default=paths["ami"] / "ES2002a.Mix-Headset.wav")
    parser.add_argument("--annotations", type=Path, default=annotation_archive(paths["ami"]))
    parser.add_argument("--output", type=Path, help="Destination JSON report under results/ami/ by default")
    args = parser.parse_args(argv)

    from processing.meetings.report import MeetingAnalyzer, save_report

    analyzer = MeetingAnalyzer(args.wav, args.annotations)
    report = analyzer.report(paths["models"] / "efficientsed")
    output = args.output or paths["results"] / "ami" / f"{analyzer.key}.json"
    save_report(report, output)
    counts = Counter(r["scope"] for r in report["records"])
    print(f"{output} ({counts['meeting']} meeting, {counts['conversation']} conversations, {counts['excerpt']} excerpts)")


if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    main()
