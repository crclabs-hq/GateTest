# gatetest-expect: mutable-default
def crawl(url, seen=set()):
    if url in seen:
        return seen
    seen.add(url)
    return seen
