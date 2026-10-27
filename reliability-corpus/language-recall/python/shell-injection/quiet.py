import subprocess


def extract(archive):
    subprocess.run(["tar", "-xf", archive, "-C", "/srv/uploads"], check=True)


def clean():
    subprocess.run("make clean", shell=True, check=True)
