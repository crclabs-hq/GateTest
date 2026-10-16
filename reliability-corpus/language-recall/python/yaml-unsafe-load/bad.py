import yaml


def load_config(path):
    with open(path) as fh:
        # gatetest-expect: yaml-unsafe-load
        return yaml.load(fh, Loader=yaml.Loader)
