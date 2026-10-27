import os
import subprocess


def extract(archive):
    # gatetest-expect: shell-injection
    subprocess.call("tar -xf %s -C /srv/uploads" % archive, shell=True)


def thumbnail(name):
    # gatetest-expect: shell-injection
    os.system(f"convert {name} -resize 64x64 thumb_{name}")
