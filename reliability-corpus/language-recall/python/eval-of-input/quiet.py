import ast


def parse_literal(text):
    return ast.literal_eval(text)


def reject(text):
    raise ValueError("refusing to eval() untrusted input: %r" % text)


class Expression:
    def __init__(self, name):
        self.name = name

    def eval(self, context):
        return context.get(self.name)
