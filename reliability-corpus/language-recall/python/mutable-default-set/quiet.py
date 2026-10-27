def crawl(url, seen=None):
    if seen is None:
        seen = set()
    seen.add(url)
    return seen


def tags(item, defaults=()):
    return tuple(defaults) + (item,)
