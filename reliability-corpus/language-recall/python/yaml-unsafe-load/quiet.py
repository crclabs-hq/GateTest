import yaml


def load_config(path):
    with open(path) as fh:
        return yaml.safe_load(fh)


def load_strict(text):
    return yaml.load(text, Loader=yaml.SafeLoader)
