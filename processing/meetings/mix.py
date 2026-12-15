"""Read clip measurements from the AMI report's saved mixed-headset frames."""
from math import ceil, floor
from statistics import median


def percentile(sorted_values, fraction):
    position = (len(sorted_values) - 1) * fraction
    lower = floor(position)
    return sorted_values[lower] + (position - lower) * (sorted_values[ceil(position)] - sorted_values[lower])


class MixProsody:
    def __init__(self, report):
        self.frames = report.get("frames", {})

    def between(self, start, end):
        frames = self.frames
        if "dbfs" not in frames:
            return {}
        origin, hop = frames["first_start_ms"], frames["hop_ms"]
        first = max(0, ceil((start - origin) / hop))
        stop = floor((end - origin - frames["duration_ms"]) / hop) + 1
        if first >= stop:
            return {}
        result = {}
        for field, column, minimum in (("level", "dbfs", 1), ("pitch", "f0_hz", 5)):
            values = sorted(v for v in frames[column][first:stop] if v is not None)
            if len(values) >= minimum:
                result[field] = round(median(values), 2)
            if len(values) >= max(2, minimum):
                result[field + "Range"] = round(percentile(values, .9) - percentile(values, .1), 2)
        return result
