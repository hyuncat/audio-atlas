"""Half-open intervals on the source audio's sample clock."""
from dataclasses import dataclass


@dataclass(frozen=True)
class Window:
    start: int
    end: int


class NisqaWindowPlanner:
    version = "balanced-6-12s-target-10s-v1"
    maximum_seconds = 12
    target_seconds = 10

    @classmethod
    def windows(cls, frames: int, rate: int):
        """Keep selections up to 12 s intact. Split longer ones evenly in source samples."""
        target = cls.target_seconds * rate
        maximum = cls.maximum_seconds * rate
        # Round to the nearest number of 10 s clips, adding one if needed for the cap.
        count = max((frames + target // 2) // target, (frames + maximum - 1) // maximum)
        for i in range(count):
            yield Window(i * frames // count, (i + 1) * frames // count)
