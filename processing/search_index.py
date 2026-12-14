"""Rebuild browser features and topic vectors for the measured example meeting."""
from process_dataset import DatasetProcessor
from processing.web.features import MeetingFeatureIndex


def main():
    paths = DatasetProcessor().paths
    index = MeetingFeatureIndex(
        ami_root=paths["ami"],
        models_dir=paths["models"],
        report_path=paths["results"] / "ami/ES2002a.json",
        database=paths["database"],
    )
    index.write(paths["project_root"] / "src/data")


if __name__ == "__main__":
    main()
