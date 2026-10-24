from flask import request


def calculate():
    expr = request.args.get("expr", "0")
    # gatetest-expect: eval
    return str(eval(expr))  # gluecron:allow-static-scan — planted bug fixture, the rule must fire here
