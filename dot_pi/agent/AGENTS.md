# Bash

- Never combine a heredoc (`<<`), stderr redirect (`2>&1` or `2>file`), and pipe (`|`) in one command. Use `|&`, group the command (`{ cmd <<'EOF' ...; } 2>&1 | ...`), or write to a temp file and redirect (`< file`).
- Avoid `bash -c`, `sh -c`, `sudo`, `xargs`, and `find -exec`. Run commands directly or chain with `&&` or `;`.
- Prefer `/tmp` (e.g. `/tmp/<dir>`) over `$TMPDIR` or `${TMPDIR}` for temporary files and directories.

# Writing style

- When reporting information to me, be extremely concise and sacrifice grammar for concision — cut words, never required detail, evidence, structure, or precision.
