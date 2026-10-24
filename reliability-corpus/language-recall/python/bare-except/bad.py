import json


def read_settings(path):
    try:
        with open(path) as fh:
            return json.load(fh)
    # gatetest-expect: bare-except
    except:
        return {}
