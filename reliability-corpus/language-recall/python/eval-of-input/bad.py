from flask import request


def calculate():
    expr = request.args.get("expr", "0")
    # gatetest-expect: eval
    return str(eval(expr))
