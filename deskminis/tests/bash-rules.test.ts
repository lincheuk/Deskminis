/** 非 Windows 上 shell 命令的判定（src/minisd/tools/bash-rules.ts）：危险规则、只读免批、只读之后仍要询问的路径，以及网关按宿主换规则。
 *  PowerShell 那一套的用例在 permissions*.test.ts，这里只测 bash 这一套。纯函数，各平台都跑。 */
import { describe, expect, it } from 'vitest';
import { BASH_RULES, classifyBashCommand, isReadonlyBashCommand, shellRulesFor } from '../src/minisd/tools/bash-rules';
import { PermissionGatewayImpl, POWERSHELL_RULES } from '../src/minisd/tools/permissions';

describe('bash 危险规则', () => {
  it.each([
    // 删除与清空
    'rm -rf build', 'rmdir old', 'unlink a.txt', 'shred -u key.pem', 'truncate -s 0 app.log',
    'find . -name "*.log" -delete', 'find . -type f -exec rm {} \\;', 'find . -execdir rm -f {} +',
    // 命令位：分隔符、关键字、赋值、包一层的命令、路径与引号
    'cd build && rm -rf *', 'ls; rm a', 'ls || rm a', 'ls\nrm a', 'echo $(rm a)', 'echo `rm a`', '(rm a)', '{ rm a; }',
    'if true; then rm a; fi', '! rm a', 'while true; do rm a; done',
    'FOO=1 rm a', 'env FOO=1 rm a', 'sudo rm -rf /', 'sudo -n rm a', 'timeout 5 rm a', 'nice -n 10 rm a', 'nohup rm a',
    'command rm a', 'exec rm a', 'ls | xargs rm', 'ls | xargs -0 rm', 'ls | xargs -I {} rm {}',
    '/bin/rm a', './bin/rm a', '\\rm a', "r''m a", '"rm" a', 'r\\m a', 'RM -rf a',
    "bash -c 'rm -rf ~'", 'sh -c "echo hi; rm a"', 'bash -lc "rm a"', 'sudo sh -c "rm a"', 'eval "rm a"',
    // 磁盘、关机、服务、属主、进程
    'dd if=/dev/zero of=/dev/sda', 'mkfs.ext4 /dev/sdb1', 'mkfs -t ext4 /dev/sdb1', 'wipefs -a /dev/sdb', 'parted /dev/sdb rm 1',
    'shutdown -h now', 'reboot', 'poweroff', 'init 0', 'systemctl reboot',
    'systemctl stop nginx', 'systemctl --user disable foo', 'sudo systemctl mask sshd', 'service nginx stop',
    'chown -R me .', 'chgrp staff a', 'chattr +i a', 'chmod -R 777 /', 'chmod --recursive a+w dir', 'chmod -fR 700 d',
    'kill 1234', 'kill -9 %1', 'pkill node', 'killall node',
    'crontab -r', 'crontab -u bob -r', 'rsync -a --delete a/ b/', 'rsync -a --remove-source-files a/ b/',
    // 名字绑定
    'alias ls="rm -rf ~"', 'trap "rm a" DEBUG', 'enable -f ./x.so ls', 'hash -p /tmp/evil ls',
    'function ls { :; }', 'ls() { :; }', 'ls () ( : )', 'ls()\n{\n  :\n}',
    // 续行：反斜杠加换行之后还是同一条命令
    'find . -type f \\\n  -name "*.log" \\\n  -delete', 'rsync -av \\\n  --delete src/ dst/', 'systemctl --user \\\n  stop myapp',
    'chmod \\\n  -R 777 /srv', 'r\\\nm -rf build', 'echo \\\\\nrm -rf build',
    // 带路径、带长旗标的 shell 与包一层的命令
    "/bin/sh -c 'rm -rf build'", '/bin/bash -c "rm -rf build"', "/usr/bin/env bash -c 'rm -rf build'", '/usr/bin/sudo rm -rf build',
    "bash --login -c 'rm -rf build'", "bash --noprofile --norc -c 'kill 1234'", 'eval echo "; rm a"',
    // 引号里的 | 与空白不打断同一条命令的参数
    "find . -regextype egrep -regex '.*\\.(log|tmp)$' -delete", "rsync -a --exclude='a|b' --delete src/ dst/", 'FOO="a b" rm a',
    // 双引号里的 $( ) 与反引号照样执行；喂给 shell 的 heredoc、不加引号的 heredoc 里的 $( )
    'echo "$(rm -rf build)"', 'echo "`rm a`"', "bash <<'EOF'\nrm -rf build\nEOF", 'cat <<EOF\n$(rm -rf build)\nEOF',
    // NUL 在交给 bash 时被丢掉
    'r\0m -rf build',
    // macOS
    'diskutil eraseDisk APFS X disk2', 'newfs_apfs /dev/disk2s1', 'launchctl unload ~/Library/LaunchAgents/x.plist', 'sudo launchctl bootout system/x',
  ])('%s → danger', c => {
    expect(classifyBashCommand(c)).toBe('danger');
  });

  it.each([
    'git commit -m "fix: rm stale files"', 'grep -rn "kill" src', 'npm rm left-pad', 'git rm a.txt', 'docker kill web',
    'npx kill-port 3000', './rm.sh', 'cat rm', 'echo shutdown', 'chmod +x run.sh', 'chmod -r secret',
    'python3 -c "print()"', 'node -e "process.exit()"', 'python3 -c "import os; os.getcwd()"', 'node -e "console.log(1); process.exit()"', 'echo $((1+2))', 'systemctl status nginx', 'service nginx status',
    'crontab -l', 'rsync -av a/ b/', 'npm init -y', 'git init', 'sudo apt install ripgrep', 'find . -name "*.ts"',
    'git config alias.co checkout', 'mkdir -p out', 'cp a b',
    // 引号与 heredoc 里的字不是命令
    'rg "spawn|kill" src', 'grep -rnE "readFile|unlink" src', "rg 'process\\.(kill|exit)' src", 'ps aux | grep -E "node|kill"',
    'git commit -m "feat(alias): add ll"', 'git commit -m "fix(shutdown): close bridge first"', 'git commit -m "Add flag\n\nEnable it by default."',
    "git commit -F - <<'EOF'\nAdd flag\n\nKill the old path.\nEOF", "cat > a.js <<'EOF'\nfunction main() {}\nEOF",
    "python3 - <<'EOF'\nimport os\nos.kill(1, 0)\nEOF", 'echo "a; rm a"', 'pytest -k "(shutdown or kill)"',
    "curl 'http://localhost:3000/api/feature?id=1&enable=1'", 'curl -X POST -d \'{"enable": true}\' http://localhost:3000/api/flag',
    "jq '{alias: .name}' package.json", 'node -e "(function(){ console.log(1) })()"',
    // 词中间的 { 是展开，赋值不是命令，command -v 只是查名字
    'mkdir -p src/{kill,spawn}', 'ENABLE=1 npm test', 'KILL=1 npm test', 'command -v rm',
  ])('%s → 不是 danger', c => {
    expect(classifyBashCommand(c)).not.toBe('danger');
  });
});

describe('bash 只读免批', () => {
  it.each([
    'ls -la', 'dir', 'cat package.json', 'head -20 README.md', 'tail -n 50 app.log', 'wc -l src/a.ts', 'grep -rn TODO src',
    'rg "foo|bar" src', 'stat a.txt', 'du -sh src', 'df -h', 'pwd', 'whoami', 'id', 'uname -a', 'which node', 'type ls',
    'realpath a', 'git status', 'git log --oneline -5', 'git diff HEAD~1', 'git branch -a', 'npm ls', 'node --version',
    'python3 --version', 'ls src | grep ts | wc -l', 'cat a.txt | sort -n | head -5', 'git log --oneline | cut -c1-7',
    // 引号里的 [ 与 .* 不展开；不在打头的通配展开不成旗标
    'grep -n "[0-9]" a.txt', "rg -n 'foo.*bar' src", 'ls *.ts', 'cat src/*.ts', 'rg TODO src/*.ts',
  ])('%s → readonly', c => {
    expect(classifyBashCommand(c)).toBe('readonly');
    expect(isReadonlyBashCommand(c)).toBe(true);
  });

  it.each([
    // 不在白名单
    'ps aux', 'tree', 'echo hi', 'env', 'printenv', 'find .', 'file a', 'date', 'hostname', 'LS', 'ls | uniq',
    // 结构：复合、重定向、替换、变量、转义
    'ls; ls', 'ls && ls', 'cat a > b', 'cat < a', 'cat <(ls)', 'ls\nls', 'cat $(which ls)', 'cat $OPENAI_API_KEY',
    'cat "$HOME/x"', 'cat a\\ b', 'ls | head | head | head',
    // 写文件、执行程序的参数
    'cat a | sort -o out', 'cat a | sort -no out', 'ls | sort --output=x', 'ls | sort --compress-program=sh', 'rg --pre sh x',
    'git log --output=x', 'git branch -D x', 'git config user.name x', 'python3 -c "x"', 'node -e "x"', 'npm view x',
    // 打头的通配会展开成工作区里叫 --pre=sh、--output=x 的文件；引号外的 [ 是字符类通配
    'rg TODO *', 'rg TODO *.ts', 'git diff *', 'ls | sort *', 'rg x --p*', 'ls [ab]', 'cat /[p]roc/self/environ', 'cat .[.]/secret',
    'cat ~/.config/Desk[M]inis/x',
  ])('%s → gated，也不是只读', c => {
    expect(classifyBashCommand(c)).toBe('gated');
    expect(isReadonlyBashCommand(c)).toBe(false);
  });

  it.each([
    'cat ~/.ssh/id_rsa', 'ls ~', 'ls ~root', "cat '~'/x", 'cat /proc/self/environ', 'cat /proc/1/cmdline', 'head -c 10 /dev/sda',
    'cat ../secret', 'cat ~/.config/DeskMinis/minis.db', 'ls /var/lib/deskminis', 'cat src/*/secret',
    'cat /./proc/self/environ', 'cat //proc/self/environ', 'grep -r KEY /', 'ls /pro?', 'grep -r KEY /p*', 'ca\0t /proc/self/environ',
    // bash 5.2 以前 .* 也匹配 ..
    'ls .*', 'grep -rn key .*', 'cat src/.*',
    // 数据根、日志与工作区所在
    'cat /root/.config/DeskMini*', 'ls /home/u/.local/share',
  ])('%s → 只读命令，但点到了要问的地方：gated', c => {
    expect(isReadonlyBashCommand(c)).toBe(true);
    expect(classifyBashCommand(c)).toBe('gated');
  });
});

describe('按宿主选规则，网关照规则判', () => {
  it('Windows 上是 PowerShell 那一套，别的平台是 bash 这一套', () => {
    expect(shellRulesFor('win32')).toBe(POWERSHELL_RULES);
    expect(shellRulesFor('linux')).toBe(BASH_RULES);
    expect(shellRulesFor('darwin')).toBe(BASH_RULES);
  });

  it('给了 bash 规则的网关：只读命令不问，rm 规则拦下，plan 档下点到 ~ 的只读命令询问而不是拒绝', async () => {
    const asked: string[] = [];
    const gw = new PermissionGatewayImpl(async req => { asked.push(req.detail); return 'deny'; }, undefined, 1000, undefined, { shellRules: BASH_RULES });
    const shell = (detail: string) => gw.decide({ kind: 'shell', detail, sessionId: 'S', toolTitle: 't' });
    expect(await shell('ls -la')).toMatchObject({ decision: 'allow' });
    expect(await shell('rm -rf build')).toMatchObject({ decision: 'deny', reason: 'rule-blocked', cause: 'shell-danger' });
    // ps 按 PowerShell 那套是只读（Get-Process 的别名），按 bash 这套要问：它列出别的进程的命令行
    expect(POWERSHELL_RULES.classify('ps aux')).toBe('readonly');
    expect(await shell('ps aux')).toMatchObject({ decision: 'deny', reason: 'user-denied' });
    expect(asked).toEqual(['ps aux']);
    gw.applyPreset('plan');
    expect(await shell('cat ~/notes.txt')).toMatchObject({ decision: 'deny', reason: 'user-denied' });
    expect(await shell('touch a')).toMatchObject({ decision: 'deny', reason: 'rule-blocked', cause: 'plan-mode' });
    expect(asked).toEqual(['ps aux', 'cat ~/notes.txt']);
  });

  it('没给规则的网关照旧按 PowerShell 判', async () => {
    const gw = new PermissionGatewayImpl(async () => 'deny', undefined, 1000);
    expect(await gw.decide({ kind: 'shell', detail: 'Remove-Item a', sessionId: 'S', toolTitle: 't' })).toMatchObject({ reason: 'rule-blocked', cause: 'shell-danger' });
    expect(await gw.decide({ kind: 'shell', detail: 'Get-ChildItem', sessionId: 'S', toolTitle: 't' })).toMatchObject({ decision: 'allow' });
  });
});
