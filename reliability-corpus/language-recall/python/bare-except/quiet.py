import os


def write_atomically(path, data):
    tmp = path + ".tmp"
    try:
        with open(tmp, "w") as fh:
            fh.write(data)
        os.replace(tmp, path)
    except:
        os.unlink(tmp)
        raise
