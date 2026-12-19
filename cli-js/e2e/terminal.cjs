// Test-only preload. Feed the prompt through pipes while simulating an interactive terminal.
for (const stream of [process.stdin, process.stdout])
  Object.defineProperty(stream, 'isTTY', { value: true });
