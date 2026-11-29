import pathlib

BF = pathlib.Path(file).with_name("fizzbuzz.bf")

def run_bf(code, max_steps=10_000_000):
jumps = {}
stack = []
for i, c in enumerate(code):
if c == "[":
stack.append(i)
elif c == "]":
j = stack.pop()
jumps[i] = j
jumps[j] = i
tape = [0] * 30000
ptr = ip = 0
out = []
steps = 0
while ip < len(code):
steps += 1
assert steps < max_steps, "program did not terminate"
c = code[ip]
if c == ">":
ptr += 1
elif c == "<":
ptr -= 1
elif c == "+":
tape[ptr] = (tape[ptr] + 1) % 256
elif c == "-":
tape[ptr] = (tape[ptr] - 1) % 256
elif c == ".":
out.append(chr(tape[ptr]))
elif c == "[" and tape[ptr] == 0:
ip = jumps[ip]
elif c == "]" and tape[ptr] != 0:
ip = jumps[ip]
ip += 1
return "".join(out)

def expected():
lines = []
for n in range(1, 101):
if n % 15 == 0:
lines.append("FizzBuzz")
elif n % 3 == 0:
lines.append("Fizz")
elif n % 5 == 0:
lines.append("Buzz")
else:
lines.append(str(n))
return "\n".join(lines) + "\n"

def test_only_valid_commands():
code = BF.read_text()
assert code, "empty program"
assert set(code) <= set("><+-.,[]"), f"invalid chars: {set(code) - set('><+-.,[]')}"

def test_fizzbuzz_output():
code = BF.read_text()
assert run_bf(code) == expected()