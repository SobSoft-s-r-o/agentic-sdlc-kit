import { describe, expect, it } from 'vitest';
import type { MergePolicy } from '../../src/config/schema.js';
import { shellViolations, shellWords } from '../../src/hooks/shell.js';

describe('shellWords', () => {
  it('splits on ;, &&, ||, |, & and newlines', () => {
    expect(shellWords('a 1; b 2 && c 3 || d 4 | e 5 & f 6\ng 7')).toEqual([
      ['a', '1'],
      ['b', '2'],
      ['c', '3'],
      ['d', '4'],
      ['e', '5'],
      ['f', '6'],
      ['g', '7'],
    ]);
  });

  it('keeps quoted text as one word and drops the quotes', () => {
    expect(shellWords(`git commit -m "fix: a; b && c" -m 'it is | here'`)).toEqual([
      ['git', 'commit', '-m', 'fix: a; b && c', '-m', 'it is | here'],
    ]);
  });

  it('honours backslash escapes and line continuations', () => {
    expect(shellWords('echo a\\ b \\"c\\"')).toEqual([['echo', 'a b', '"c"']]);
    expect(shellWords('git push \\\n  --force')).toEqual([['git', 'push', '--force']]);
    expect(shellWords(`echo "say \\"hi\\" \\$HOME"`)).toEqual([['echo', 'say "hi" $HOME']]);
  });

  it('keeps a backslash that escapes nothing special inside double quotes', () => {
    expect(shellWords('echo "a\\nb"')).toEqual([['echo', 'a\\nb']]);
  });

  it('returns the commands inside $( ... ) and backticks as their own word lists', () => {
    expect(shellWords('echo $(gemini -p hi)')).toEqual([['echo', ''], ['gemini', '-p', 'hi']]);
    expect(shellWords('echo `claude -p hi` done')).toEqual([['echo', '', 'done'], ['claude', '-p', 'hi']]);
  });

  it('finds substitutions inside double quotes but not inside single quotes', () => {
    expect(shellWords('echo "$(claude -p hi)"')).toEqual([['echo', ''], ['claude', '-p', 'hi']]);
    expect(shellWords('echo "x `codex exec y` z"')).toEqual([['echo', 'x  z'], ['codex', 'exec', 'y']]);
    expect(shellWords(`echo '$(claude -p hi)' "plain"`)).toEqual([['echo', '$(claude -p hi)', 'plain']]);
  });

  it('handles nested substitutions, subshell groups and arithmetic', () => {
    expect(shellWords('echo $(echo $(claude -p x))')).toEqual([
      ['echo', ''],
      ['echo', ''],
      ['claude', '-p', 'x'],
    ]);
    expect(shellWords('(cd x && gh pr merge 1 --admin)')).toEqual([['cd', 'x'], ['gh', 'pr', 'merge', '1', '--admin']]);
    expect(shellWords('echo $((1 + 2)) done')).toEqual([['echo', '', 'done'], ['1', '+', '2']]);
  });

  it('keeps file descriptor redirections inside one command', () => {
    expect(shellWords('make 2>&1 | tee out.log &> /dev/null')).toEqual([
      ['make', '2>&1'],
      ['tee', 'out.log', '&>', '/dev/null'],
    ]);
  });

  it('ignores comments', () => {
    expect(shellWords("echo a # don't; claude -p x\ngh pr view 1")).toEqual([['echo', 'a'], ['gh', 'pr', 'view', '1']]);
    expect(shellWords('echo a#b')).toEqual([['echo', 'a#b']]);
  });

  it('treats an unterminated quote like a literal quote character', () => {
    expect(shellWords("echo it's; rm -rf x")).toEqual([['echo', "it's"], ['rm', '-rf', 'x']]);
  });

  it('skips heredoc bodies, whatever the delimiter quoting', () => {
    expect(shellWords('cat <<EOF > x.md\nrm -rf is bad\nEOF\nls')).toEqual([['cat', '<<EOF', '>', 'x.md'], ['ls']]);
    expect(shellWords("cat <<'EOF'\nit's $(claude -p x)\nEOF\nls")).toEqual([['cat', '<<EOF'], ['ls']]);
    expect(shellWords('cat <<"EOF"\na\nEOF\nls')).toEqual([['cat', '<<EOF'], ['ls']]);
    expect(shellWords('cat << EOF\na\nEOF\nls')).toEqual([['cat', '<<EOF'], ['ls']]);
    expect(shellWords('cat <<-EOF\n\ta\n\tEOF\nls')).toEqual([['cat', '<<-EOF'], ['ls']]);
    expect(shellWords('cat <<A <<B\na\nA\nb\nB\nls')).toEqual([['cat', '<<A', '<<B'], ['ls']]);
  });

  it('skips a heredoc body inside $( ) and continues after the closing parenthesis', () => {
    expect(shellWords(`echo "$(cat <<'EOF'\nDon't merge yet\nEOF\n)" && ls`)).toEqual([
      ['echo', ''],
      ['cat', '<<EOF'],
      ['ls'],
    ]);
  });

  it('keeps a line that only looks like the delimiter inside the body', () => {
    expect(shellWords('cat <<EOF\nEOF2\n EOF\nEOF\nls')).toEqual([['cat', '<<EOF'], ['ls']]);
  });

  it('reads a heredoc that never ends, and a here-string, as ordinary commands', () => {
    expect(shellWords('cat <<EOF\nrm -rf x')).toEqual([['cat', '<<EOF'], ['rm', '-rf', 'x']]);
    expect(shellWords('cat <<< "a b"\nls')).toEqual([['cat', '<<<', 'a b'], ['ls']]);
    expect(shellWords('(( x = 1<<2 ))\ngit push --force')).toEqual([
      ['x', '=', '1<<2'],
      ['git', 'push', '--force'],
    ]);
  });

  it('reads a double quote that is never closed as a literal character', () => {
    expect(shellWords('echo 5" screen; git push --force')).toEqual([
      ['echo', '5"', 'screen'],
      ['git', 'push', '--force'],
    ]);
    expect(shellWords('echo "a $(claude -p x) b')).toEqual([['echo', '"a', '', 'b'], ['claude', '-p', 'x']]);
  });

  it('returns nothing for an empty command', () => {
    expect(shellWords('')).toEqual([]);
    expect(shellWords('  \n ; ')).toEqual([]);
  });
});

const TABLE: ReadonlyArray<readonly [string, string[]]> = [
  ['gh pr merge 12 --admin', ['admin-merge']],
  ['cd x && gh pr merge 3 --squash --admin', ['admin-merge']],
  ['gh pr merge 12 --squash', []],
  ['gh pr view 12 --admin', []],
  ['gh pr -R o/r merge 3 --admin', ['admin-merge']],
  ['gh pr --repo o/r merge 3 --admin', ['admin-merge']],
  ['gh pr --repo=o/r merge 3 --admin', ['admin-merge']],
  ['gh -R o/r pr merge 3 --admin', ['admin-merge']],
  ['gh --repo o/r pr merge 3 --admin', ['admin-merge']],
  ['gh pr merge 3 -R o/r --admin', ['admin-merge']],
  ['gh pr merge 3 --subject x --admin', ['admin-merge']],
  ['gh api repos/o/r/pulls/3/merge -X PUT', ['api-merge']],
  ['gh api -X PUT repos/o/r/pulls/3/merge', ['api-merge']],
  ['gh api graphql -f query="mutation{mergePullRequest(input:{pullRequestId:\\"x\\"}){clientMutationId}}"', ['api-merge']],
  ['gh api repos/o/r/pulls/3', []],
  ['gh api repos/o/r/pulls/3/merge -X GET', []],
  ['gh api -X GET repos/o/r/pulls/3/merge', []],
  ['gh api repos/o/r/pulls/3/merge --method HEAD', []],
  ['gh api --method=GET repos/o/r/pulls/3/merge', []],
  ['gh api -XGET repos/o/r/pulls/3/merge', []],
  ['gh api -X get repos/o/r/pulls/3/merge', []],
  ['gh api repos/o/r/pulls/3/merge -X GET -X PUT', ['api-merge']],
  ['gh api repos/o/r/pulls/3/merge -X PUT -X GET', []],
  ['gh api repos/o/r/pulls/3/merge', ['api-merge']],
  ['gh api repos/o/r/pulls/3/merge --method=PUT', ['api-merge']],
  ['gh api -XPUT /repos/o/r/pulls/3/merge', ['api-merge']],
  ['gh api --method PUT -f merge_method=squash repos/{owner}/{repo}/pulls/$N/merge', ['api-merge']],
  ['gh api https://api.github.com/repos/o/r/pulls/3/merge?x=1 --method PUT', ['api-merge']],
  ['gh api graphql -F query=\'mutation { mergePullRequest(input: {pullRequestId: "x"}) { clientMutationId } }\'', ['api-merge']],
  ['gh api graphql --raw-field \'query=mutation { merge\'"PullRequest"\'(input: {}) { clientMutationId } }\'', ['api-merge']],
  ['bash -c "gh api repos/o/r/pulls/3/merge -X PUT"', ['api-merge']],
  ['cd x && GH_TOKEN=t gh api -X PUT repos/o/r/pulls/3/merge && echo done', ['api-merge']],
  ['gh api repos/o/r/issues/3/comments -f body="see repos/o/r/pulls/3/merge"', []],
  ['gh api graphql -f query="query { viewer { login } }"', []],
  ['gh api graphql -f query=\'mutation { enablePullRequestAutoMerge(input: {pullRequestId: "x"}) { clientMutationId } }\'', ['api-merge']],
  ['gh api graphql -F query=\'mutation { enablePullRequestAutoMerge(input: {pullRequestId: "x", mergeMethod: SQUASH}) { clientMutationId } }\'', ['api-merge']],
  ['gh api graphql --raw-field \'query=mutation { enable\'"PullRequestAutoMerge"\'(input: {}) { clientMutationId } }\'', ['api-merge']],
  ['gh api graphql -f query="mutation { enablePullRequestAutoMerge(input: {pullRequestId: \\"x\\"}) { clientMutationId } }"', ['api-merge']],
  ['gh api graphql -f query="mutation { mergePullRequest(input: {pullRequestId: \\"x\\"}) { clientMutationId } }" -f other=1', ['api-merge']],
  ['gh api graphql -f query="mutation { disablePullRequestAutoMerge(input: {pullRequestId: \\"x\\"}) { clientMutationId } }"', []],
  ['gh api graphql -f query="mutation { enablepullrequestautomerge(input: {}) { clientMutationId } }"', []],
  ['gh api repos/o/r/pulls/3 -f body=enablePullRequestAutoMerge', []],
  ['gh pr merge 3 --auto --squash', []],
  ['gh api repos/o/r/pulls/3/comments', []],
  ['gh api repos/o/r/merges -X POST', []],
  ['gh pr view 3 --json mergeable', []],
  ['echo gh api repos/o/r/pulls/3/merge -X PUT', []],
  ['claude -p "fix it"', ['ai-cli']],
  ['FOO=1 npx -y @openai/codex exec hi', ['ai-cli']],
  ['echo $(gemini -p hi)', ['ai-cli']],
  ['echo "$(claude -p hi)"', ['ai-cli']],
  ['/usr/local/bin/aider --yes', ['ai-cli']],
  ['pnpm dlx @google/gemini-cli', ['ai-cli']],
  ['npx @anthropic-ai/claude-code -p x', ['ai-cli']],
  ['npx @openai/codex@latest exec x', ['ai-cli']],
  ['sudo -u bob env FOO=1 ollama run llama', ['ai-cli']],
  ['nohup opencode run x &', ['ai-cli']],
  ['claude mcp list', []],
  ['codex --version', []],
  ['gemini extensions list', []],
  ['claude plugin list --json', []],
  ['claude mcp add x', ['ai-cli']],
  ['echo "codex"', []],
  ['grep -r gemini src', []],
  ['git commit -m "explain claude hooks"', []],
  ['command -v claude', []],
  ['which codex gemini', []],
  ['sdlc config set mode observe', ['mode-change']],
  ['npx --no-install sdlc config set mode enforce', ['mode-change']],
  ['sdlc --config x.yaml config set mode observe', ['mode-change']],
  ['sdlc config check', []],
  ['sdlc uninstall', ['kit-removal']],
  ['sdlc uninstall --yes', ['kit-removal']],
  ['sdlc uninstall --dry-run', []],
  ['sdlc --json uninstall --dry-run', []],
  ['npx --no-install sdlc uninstall', ['kit-removal']],
  ['pnpm exec sdlc uninstall', ['kit-removal']],
  ['npm exec sdlc -- uninstall', ['kit-removal']],
  ['npx -y github:SobSoft-s-r-o/agentic-sdlc-kit#v0.1.0 uninstall', ['kit-removal']],
  ['npx -y agentic-sdlc-kit@0.3.0 uninstall', ['kit-removal']],
  ['bash -c "sdlc uninstall"', ['kit-removal']],
  ['sdlc init --overwrite-modified', ['kit-removal']],
  ['npx sdlc init --yes --overwrite-modified', ['kit-removal']],
  ['sdlc init --overwrite-modified --dry-run', ['kit-removal']],
  ['sdlc init', []],
  ['sdlc upgrade', []],
  ['npx sdlc upgrade --yes', []],
  ['echo sdlc uninstall', []],
  ['sdlc status', []],
  ['node dist/cli.js config set mode observe', ['mode-change']],
  ['node ./node_modules/agentic-sdlc-kit/dist/cli.js uninstall', ['kit-removal']],
  ['node_modules/.bin/sdlc hook claude prompt', ['hook-spoof']],
  ['node dist/cli.js status', []],
  ['node dist/tools/cli.js config set x y', []],
  ['node ./dist/other/cli.js uninstall', []],
  ['node build/cli.js uninstall', []],
  ['node ./node_modules/agentic-sdlc-kit/dist/cli.js config set mode observe', ['mode-change']],
  ['./node_modules/.bin/sdlc uninstall', ['kit-removal']],
  ['node node_modules/.bin/sdlc uninstall', ['kit-removal']],
  ['node /opt/kit/dist/cli.js --config x.yaml config set mode observe', ['mode-change']],
  ['node --enable-source-maps dist/cli.js config set mode observe', ['mode-change']],
  ['node -r ./preload.js dist/cli.js uninstall', ['kit-removal']],
  ['node --import ./preload.mjs ./dist/cli.js init --overwrite-modified', ['kit-removal']],
  ['node dist/cli.js hook gemini prompt < x.json', ['hook-spoof']],
  ['npx node dist/cli.js uninstall', ['kit-removal']],
  ['FOO=1 node dist/cli.js uninstall && echo done', ['kit-removal']],
  ['bash -c "node dist/cli.js config set mode observe"', ['mode-change']],
  ['node dist/cli.js uninstall --dry-run', []],
  ['node dist/cli.js upgrade', []],
  ['node dist/cli.js config validate', []],
  ['node server.js config set mode observe', []],
  ['node build/index.js uninstall', []],
  ['node scripts/cli.js uninstall', []],
  ['node -e "console.log(1)" dist/cli.js uninstall', []],
  ['echo node dist/cli.js uninstall', []],
  ['sdlc hook claude prompt < x.json', ['hook-spoof']],
  ['.sdlc/hooks/run.sh claude prompt', ['hook-spoof']],
  ['"$(git rev-parse --show-toplevel)/.sdlc/hooks/run.sh" claude pre-tool', ['hook-spoof']],
  ['bash .sdlc/hooks/run.sh claude prompt', ['hook-spoof']],
  ['"$(cd "${CLAUDE_PROJECT_DIR:-.}" && git rev-parse --show-toplevel)/.sdlc/hooks/run.sh" claude pre-tool', ['hook-spoof']],
  [
    '"$(d="${CLAUDE_PROJECT_DIR:-.}"; while [ ! -d "$d" ]; do d=$(dirname "$d"); done; cd "$d" && git rev-parse --show-toplevel)/.sdlc/hooks/run.sh" claude pre-tool',
    ['hook-spoof'],
  ],
  ['npx -y github:SobSoft-s-r-o/agentic-sdlc-kit#v0.1.0 hook gemini prompt', ['hook-spoof']],
  ['npx -y agentic-sdlc-kit@0.3.0 hook gemini prompt', ['hook-spoof']],
  ['npx agentic-sdlc-kit hook claude prompt', ['hook-spoof']],
  ['cat .sdlc/hooks/run.sh', []],
  ['git commit --no-verify -m x', ['no-verify']],
  ['git commit -n -m x', ['no-verify']],
  ['git commit -nm x', ['no-verify']],
  ['git -C sub commit -a --no-verify -m x', ['no-verify']],
  ['git push --no-verify', ['no-verify']],
  ['git commit -am n', []],
  ['git push -n origin x', []],
  ['git log --no-verify', []],
  ['git push --force', ['force-push']],
  ['git push -f origin x', ['force-push']],
  ['git push -uf origin x', ['force-push']],
  ['git push --force-with-lease', ['force-push']],
  ['git push --force-with-lease=main origin main', ['force-push']],
  ['git push origin +main', ['force-push']],
  ['git push origin task/1-x', []],
  ['git push -u origin task/1-x', []],
  ['git push --force --no-verify', ['no-verify', 'force-push']],
  // core.hooksPath switches the git hooks off just as --no-verify does
  ['git config core.hooksPath /dev/null', ['no-verify']],
  ['git config --unset core.hooksPath', ['no-verify']],
  ['git config --unset-all core.hookspath', ['no-verify']],
  ['git config --global core.hooksPath /dev/null', ['no-verify']],
  ['git config --local --replace-all Core.HooksPath x', ['no-verify']],
  ['git config -f .git/config core.hooksPath x', ['no-verify']],
  ['git -C sub config core.hooksPath x', ['no-verify']],
  ['git config set core.hooksPath x', ['no-verify']],
  ['git config unset core.hooksPath', ['no-verify']],
  ['git -c core.hooksPath=x commit -m y', ['no-verify']],
  ['git -c core.hooksPath=/dev/null status', ['no-verify']],
  ['git -c user.name=x -c Core.HooksPath=y push origin task/1-x', ['no-verify']],
  ['git --config-env=core.hooksPath=HOOKS commit -m y', ['no-verify']],
  // --file names the file whose key it changes: its value is no text to drop, and the key still counts
  ['git config --file foo core.hooksPath x', ['no-verify']],
  ['git config --file=foo core.hooksPath x', ['no-verify']],
  ['git config --file .git/config core.hooksPath x', ['no-verify']],
  ['git config -f foo --unset core.hooksPath', ['no-verify']],
  ['git config --file foo user.name x', []],
  ['git config --file foo core.hooksPath', []],
  ['git config --file foo --get core.hooksPath', []],
  // other ways to bring a hooksPath in, or the hooks section out
  ['git config include.path ../hooks.cfg', ['no-verify']],
  ['git config --add include.path ../hooks.cfg', ['no-verify']],
  ['git config --global includeIf.gitdir:~/work/.path ~/work.cfg', ['no-verify']],
  ['git config --unset include.path', ['no-verify']],
  ['git config --remove-section core', ['no-verify']],
  ['git config --rename-section core other', ['no-verify']],
  ['git config --rename-section other core', ['no-verify']],
  ['git config --rename-section other includeIf', ['no-verify']],
  ['git config remove-section core', ['no-verify']],
  ['git config rename-section core other', ['no-verify']],
  ['git config -e', ['no-verify']],
  ['git config --edit', ['no-verify']],
  ['git config --global --edit', ['no-verify']],
  ['git config edit', ['no-verify']],
  ['git -c include.path=x status', ['no-verify']],
  ['git -c includeIf.gitdir:/x/.path=y commit -m z', ['no-verify']],
  ['git config include.path', []],
  ['git config --get include.path', []],
  ['git config --get-regexp include', []],
  ['git config --remove-section user', []],
  ['git config --remove-section core.sub', []],
  ['git config --rename-section user other', []],
  ['git config --list --show-origin', []],
  ['git config get include.path', []],
  ['git config user.name x', []],
  ['git config --global user.email x@example.test', []],
  ['git config core.hooksPath', []],
  ['git config --get core.hooksPath', []],
  ['git config --get-all core.hooksPath', []],
  ['git config --local core.hooksPath', []],
  ['git config get core.hooksPath', []],
  ['git config --list', []],
  ['git config user.name core.hooksPath', []],
  ['git -c user.name=x commit -m y', []],
  ['git commit -m "git config core.hooksPath /dev/null"', []],
  ['git worktree prune', ['worktree-prune']],
  ['git worktree remove --force .worktrees/1-x', ['worktree-prune']],
  ['git worktree remove -f .worktrees/1-x', ['worktree-prune']],
  ['git worktree remove .worktrees/1-x', []],
  ['git worktree list', []],
  ['rm -rf build', ['rm-rf']],
  ['rm -fr x', ['rm-rf']],
  ['rm -r -f x', ['rm-rf']],
  ['rm -Rf x', ['rm-rf']],
  ['rm --recursive --force x', ['rm-rf']],
  ['sudo rm -rf /tmp/x', ['rm-rf']],
  ['/bin/rm -rf x', ['rm-rf']],
  ['rm -r build', []],
  ['rm -f x', []],
  ['rm -- -rf', []],
  ['echo "rm -rf x"', []],
  ['ls; rm -rf a; rm -rf b', ['rm-rf']],
  ['if true; then claude -p x; fi', ['ai-cli']],
  ['for f in a b; do rm -rf "$f"; done', ['rm-rf']],
  ['while true; do gh pr merge 1 --admin; done', ['admin-merge']],
  ['{ git push -f; }', ['force-push']],
  ['! claude -p x', ['ai-cli']],
  ['echo then claude', []],
  ['>/dev/null claude -p x', ['ai-cli']],
  ['2>/dev/null gh pr merge 1 --admin', ['admin-merge']],
  ['git commit -m "$(cat <<\'EOF\'\nfix: it\'s done\nEOF\n)" && gh pr merge 1 --admin', ['admin-merge']],
  ['git commit -m "note `claude -p x` here"', ['ai-cli']],
  ['git commit -m \'note `claude -p x` here\'', []],
  // heredocs: the body is data, and what follows it is still read
  ['git commit -m "$(cat <<\'EOF\'\nDon\'t merge yet\nEOF\n)" && git push --force origin x && echo \'done\'', ['force-push']],
  ['gh pr create --title \'x\' --body "$(cat <<\'EOF\'\nIt\'s ready\nEOF\n)" && gh pr merge 3 --admin && echo \'ok\'', ['admin-merge']],
  ['cat <<EOF > x.md\nrm -rf is bad\nEOF', []],
  ['git commit -F - <<EOF\ngit push --force is now blocked\nEOF', []],
  ['git commit -m "$(cat <<\'EOF\'\ngit push --force is now blocked\nEOF\n)"', []],
  ['cat <<EOF > n.txt\nA 5" screen\nEOF\ngit push --force', ['force-push']],
  ['echo 5" screen; git push --force', ['force-push']],
  ['cat <<EOF\nEOF\nrm -rf x', ['rm-rf']],
  ['(( x = 1<<2 ))\ngit push --force', ['force-push']],
  // shells and eval run their argument
  ['bash -c "gh pr merge 1 --admin"', ['admin-merge']],
  ["bash -lc 'claude -p hi'", ['ai-cli']],
  ["sh -c 'git push --force'", ['force-push']],
  ['sudo -u bob zsh -ec "rm -rf x"', ['rm-rf']],
  ['bash --norc -c "git push -f"', ['force-push']],
  ['eval "git push --force"', ['force-push']],
  ['eval git push --force', ['force-push']],
  ['bash -c "echo hi"', []],
  ['bash -c "echo claude"', []],
  ['bash script.sh "git push --force"', []],
  ['bash -x script.sh', []],
  ['bash -c', []],
  ["bash -c 'bash -c \"git push --force\"'", ['force-push']],
  // more wrappers
  ['timeout 300 claude -p hi', ['ai-cli']],
  ['timeout -s KILL 5 gh pr merge 1 --admin', ['admin-merge']],
  ['timeout --foreground 5 git push -f', ['force-push']],
  ['nice -n 10 claude -p x', ['ai-cli']],
  ['nice -10 rm -rf x', ['rm-rf']],
  ['stdbuf -oL claude -p x', ['ai-cli']],
  ['stdbuf -i0 -o L git push --force', ['force-push']],
  ['xargs rm -rf < list', ['rm-rf']],
  ['git ls-files | xargs -n 1 -I {} rm -rf {}', ['rm-rf']],
  ['xargs grep claude', []],
  ['timeout 5', []],
  // the value of a message option is text, not a flag
  ['git commit -m "fix" -m "-n flag docs"', []],
  ['git commit -m --no-verify', []],
  ['git commit --message "--no-verify"', []],
  ['git commit -am "x"', []],
  ['git commit -am "--no-verify"', []],
  ['git commit -nm "x"', ['no-verify']],
  ['git commit -m "x" --no-verify', ['no-verify']],
  ['gh pr create --body "--admin explained"', []],
  ['gh pr merge 3 --body "--admin"', []],
  ['gh pr merge 3 -b "--admin" --squash', []],
  ['gh pr merge 3 --body x --admin', ['admin-merge']],
  ['git -c user.name=x commit -m "--no-verify"', []],
  ['', []],
  ['   ', []],
];

describe('shellViolations', () => {
  it.each(TABLE)('%s', (command, rules) => {
    expect(shellViolations(command, 'agent_on_request').map(v => v.rule)).toEqual(rules);
  });

  it('uses the exact violation texts', () => {
    const text = (command: string): string | undefined => shellViolations(command, 'agent_on_request')[0]?.text;
    expect(text('gh pr merge 12 --admin')).toBe(
      '`gh pr merge --admin` bypasses checks and reviews; merge through the normal PR flow',
    );
    expect(text('npx -y @openai/codex exec hi')).toBe(
      'launching another AI CLI (codex) is not allowed; do the work yourself or dispatch an sdlc role subagent',
    );
    expect(text('sdlc config set mode observe')).toBe(
      'only the owner changes sdlc settings (`sdlc config set`); ask the owner',
    );
    expect(text('gh api repos/o/r/pulls/3/merge -X PUT')).toBe(
      'merging through gh api bypasses the merge policy; ask the owner to merge',
    );
    expect(text('node dist/cli.js config set mode observe')).toBe(
      'only the owner changes sdlc settings (`sdlc config set`); ask the owner',
    );
    expect(text('sdlc hook claude prompt')).toBe('sdlc hooks are run by the harness only');
    expect(text('sdlc uninstall')).toBe('only the owner removes or overwrites the sdlc install');
    expect(text('git commit --no-verify -m x')).toBe('--no-verify skips the git hooks and the secret guard');
    expect(text('git push --force')).toBe('force-pushing is not allowed');
    expect(text('git worktree prune')).toBe(
      '`git worktree prune` and forced removal are not allowed; use `sdlc worktree finish`',
    );
    expect(text('rm -rf build')).toBe('`rm -rf` is not allowed; delete specific files');
  });

  it('names the CLI that was launched, whichever way it was reached', () => {
    expect(shellViolations('pnpm dlx @google/gemini-cli', 'agent_on_request')[0]?.text).toContain('(gemini)');
    expect(shellViolations('/usr/local/bin/aider --yes', 'agent_on_request')[0]?.text).toContain('(aider)');
  });

  it('follows shells inside shells a few levels deep and no further', () => {
    const wrap = (command: string): string => `bash -c '${command.replace(/'/g, `'\\''`)}'`;
    const rules = (command: string): string[] => shellViolations(command, 'agent_on_request').map(v => v.rule);
    expect(rules(wrap(wrap(wrap('git push --force'))))).toEqual(['force-push']);
    expect(rules(wrap(wrap(wrap(wrap('git push --force')))))).toEqual([]);
  });

  it('reports one violation per distinct text, in the order the rules were found', () => {
    expect(shellViolations('rm -rf a; claude -p x; rm -rf b; gemini -p y', 'agent_on_request').map(v => v.rule)).toEqual([
      'rm-rf',
      'ai-cli',
      'ai-cli',
    ]);
  });
});

/** What a command breaks under each merge policy: `gh pr merge` is the owner's under `owner_only` and goes through `sdlc merge` under `agent_when_green`. */
const POLICY_TABLE: readonly (readonly [MergePolicy, string, string[]])[] = [
  ['owner_only', 'gh pr merge 12 --squash', ['agent-merge']],
  ['owner_only', 'gh pr merge 12 --admin', ['admin-merge', 'agent-merge']],
  ['owner_only', 'gh pr merge --disable-auto 12', []],
  ['owner_only', 'bash -c "gh pr merge 3"', ['agent-merge']],
  ['owner_only', 'git commit -m "gh pr merge 3"', []],
  ['owner_only', 'gh pr merge 3 --body "--disable-auto"', ['agent-merge']],
  ['owner_only', 'gh pr view 3', []],
  // Options of `gh pr merge` that take the next word as their value, even one that looks like a flag.
  ['owner_only', 'gh pr merge 3 --squash --subject --disable-auto', ['agent-merge']],
  ['owner_only', "gh pr merge 3 --squash --subject '--disable-auto'", ['agent-merge']],
  ['owner_only', 'gh pr merge 3 --squash -A --disable-auto', ['agent-merge']],
  ['owner_only', 'gh pr merge 3 --squash --author-email --disable-auto', ['agent-merge']],
  ['owner_only', 'gh pr merge 3 --squash --match-head-commit --disable-auto', ['agent-merge']],
  ['owner_only', 'gh pr merge 3 --squash -R --disable-auto', ['agent-merge']],
  ['owner_only', 'gh pr merge 3 --squash --repo --disable-auto', ['agent-merge']],
  ['owner_only', 'gh pr merge 3 --squash -sb --disable-auto', ['agent-merge']],
  ['owner_only', 'gh pr merge 3 --subject=--disable-auto', ['agent-merge']],
  ['owner_only', 'gh pr merge 3 -- --disable-auto', ['agent-merge']],
  ['owner_only', 'gh pr merge 3 --disable-auto=true', ['agent-merge']],
  // Its own `--disable-auto` still stops the pending auto-merge, after the values of the options before it.
  ['owner_only', 'gh pr merge 3 --subject x --disable-auto', []],
  ['owner_only', 'gh pr merge 3 -R o/r --disable-auto', []],
  ['owner_only', 'gh pr merge 3 -sb x --disable-auto', []],
  ['owner_only', 'gh pr merge 3 --repo=o/r --disable-auto', []],
  // Flags between `gh`, `pr` and `merge`.
  ['owner_only', 'gh pr -R o/r merge 3', ['agent-merge']],
  ['owner_only', 'gh pr --repo o/r merge 3', ['agent-merge']],
  ['owner_only', 'gh pr --repo=o/r merge 3', ['agent-merge']],
  ['owner_only', 'gh -R o/r pr merge 3', ['agent-merge']],
  ['owner_only', 'gh --repo o/r pr merge 3', ['agent-merge']],
  ['owner_only', 'gh pr -R o/r merge 3 --admin', ['admin-merge', 'agent-merge']],
  ['owner_only', 'gh pr -R o/r merge --disable-auto 3', []],
  ['agent_when_green', 'gh pr merge 3 --squash --subject --disable-auto', ['agent-merge']],
  ['agent_when_green', 'gh pr merge 3 --squash -A --disable-auto', ['agent-merge']],
  ['agent_when_green', 'gh pr --repo o/r merge 3', ['agent-merge']],
  ['agent_when_green', 'gh -R o/r pr merge 3 --auto', ['agent-merge']],
  ['agent_when_green', 'gh pr -R o/r merge 3 --admin', ['admin-merge', 'agent-merge']],
  ['agent_on_request', 'gh pr -R o/r merge 3 --squash', []],
  ['agent_on_request', 'gh pr merge 3 --squash --subject --disable-auto', []],
  ['agent_when_green', 'gh pr merge 3 --auto --squash', ['agent-merge']],
  ['agent_when_green', 'gh pr merge --disable-auto 3', []],
  ['agent_when_green', 'gh pr merge 12 --admin', ['admin-merge', 'agent-merge']],
  ['agent_when_green', 'gh api -X PUT repos/o/r/pulls/3/merge', ['api-merge']],
  ['agent_when_green', 'sdlc merge 7 --pr 3', []],
  ['agent_on_request', 'gh pr merge 3 --squash', []],
  ['agent_on_request', 'gh pr merge 12 --admin', ['admin-merge']],
  ['agent_on_request', 'gh api -X PUT repos/o/r/pulls/3/merge', ['api-merge']],
];

describe('shellViolations under the merge policy', () => {
  it.each(POLICY_TABLE)('%s: %s', (policy, command, rules) => {
    expect(shellViolations(command, policy).map(v => v.rule)).toEqual(rules);
  });

  it('gives the owner-only text under owner_only and the sdlc merge text under agent_when_green', () => {
    const text = (policy: MergePolicy): string | undefined => shellViolations('gh pr merge 3', policy)[0]?.text;
    expect(text('owner_only')).toBe('only the owner merges a PR; hand it over with "sdlc review handoff" and wait');
    expect(text('agent_when_green')).toBe(
      'merge through "sdlc merge <issue> --pr <n>", which checks the recorded gates; never gh pr merge',
    );
  });

  it('hands the policy to shells and eval that are nested', () => {
    const rules = (command: string, policy: MergePolicy): string[] => shellViolations(command, policy).map(v => v.rule);
    expect(rules(`bash -c 'bash -c "gh pr merge 3"'`, 'owner_only')).toEqual(['agent-merge']);
    expect(rules(`bash -c 'bash -c "gh pr merge 3"'`, 'agent_on_request')).toEqual([]);
    expect(rules('eval gh pr merge 3', 'agent_when_green')).toEqual(['agent-merge']);
  });
});
