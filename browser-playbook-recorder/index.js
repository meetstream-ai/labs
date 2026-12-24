if (process.argv.length === 2) process.argv.push('--help');
await import('./src/cli.js');
