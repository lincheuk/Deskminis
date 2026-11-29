/** 非 Windows 上 shell 命令的判定：命令由 bash 执行（shell.ts 的 DRIVER_BASH），危险规则与只读免批判定对应 permissions.ts 里 PowerShell 的那一套，
 *  门槛也照它：危险规则只收不可逆、系统级、重绑名字的命令，命中了哪个档位都不放行；只读白名单宁可漏放，不可错放。
 *
 *  和那一套一样是读文本：变量展开、$'…' 里的转义、运行时拼出来的命令名都认不出。Windows 上另有 PowerShell 解析器再判一次（shell-analysis.ts），
 *  这里没有（冻结的依赖里没有 bash 解析器），也还没有沙箱：完全访问档下拦得住的只有这几条规则认得出的写法；
 *  工作区里指到别处的符号链接（克隆来的仓库里就可能有）只读白名单也看不出来。 */
import {
  asksEvenIfReadonly, flagTokenUnsafe, POWERSHELL_RULES, readonlyQuotesSafe, secondTokenRulesAllow, splitTopLevelPipes,
  type CommandClass, type ShellRules,
} from './permissions';

// ---------- 危险命令 ----------

/** 分隔符：命令位从这些字符之后开始。路径、赋值、旗标里都不许出现它们，扫描到下一个分隔符为止，不会从每个起点扫到命令末尾。 */
const SEP = String.raw`;|&(){}\n\x60`;
/** 命令位的起点：行首，; | & ( ) { } 换行与反引号之后（含 && || $( ），find 的 -exec / -execdir / -ok / -okdir 之后。 */
const START = String.raw`(?:^|[${SEP}]|\s-(?:exec|execdir|ok|okdir)\s)`;
/** 起点与命令名之间可以有的东西：if / then / ! 这类关键字；VAR=值 赋值；包一层的命令（sudo、/usr/bin/env、xargs、timeout 5、
 *  sh -c、bash --login -c、eval……）和它们以 - 开头的旗标、数字参数。别的参数不跳：sudo -u root rm 里的 root 会被当成命令名，
 *  后面的 rm 认不出。command -v / -V 只是查名字。 */
const KEYWORD = String.raw`(?:if|then|else|elif|do|while|until|!)\s+`;
const ASSIGN = String.raw`\w+=[^\s${SEP}]*\s+`;
const SHELL_C = String.raw`(?:ba|da|z|k)?sh(?:\s+-[\w-]+)*\s+-\w*c`;
const WRAPPER = String.raw`(?:[^\s${SEP}]*/)?(?:sudo|doas|env|command(?!\s+-\w*[vV])|builtin|exec|nohup|time|nice|setsid|timeout|xargs|eval|${SHELL_C})`
  + String.raw`(?:\s+(?:-[^\s${SEP}]*|\d[^\s${SEP}]*))*\s+`;
/** 命令名前面的路径：/bin/rm、./x/rm。 */
const PATH = String.raw`(?:[^\s${SEP}]*/)?`;
const POSITION = String.raw`${START}\s*(?:${KEYWORD}|${ASSIGN}|${WRAPPER})*${PATH}`;
/** 命令名到此为止：rm.sh、kill-port、mkfs-helper 是别的程序，KILL=1 是赋值。 */
const END = String.raw`(?![\w.=-])`;
/** 同一条命令里（不跨 ; | & 换行）后面的参数。 */
const ARGS = String.raw`[^;|&\n]*\s`;

/** 程序名不分大小写：macOS 的文件系统默认不分大小写，RM 也找得到 rm。shell 的内建命令与关键字（alias、trap、function……）分大小写。 */
const at = (rest: string, flags = 'i'): RegExp => new RegExp(POSITION + rest, flags);
const named = (...names: string[]): RegExp => at(`(?:${names.join('|')})${END}`);
const builtin = (...names: string[]): RegExp => at(`(?:${names.join('|')})${END}`, '');

const DANGER = [
  // 删除与清空文件（Remove-Item、Clear-Content 那一类）
  named('rm', 'rmdir', 'unlink', 'shred', 'truncate'),
  at(String.raw`find${END}${ARGS}-delete${END}`),
  // 磁盘与分区（format、diskpart、Clear-Disk 那一类）；macOS 上是 diskutil 的抹盘、分区与 newfs_*
  named('dd', String.raw`mkfs(?:\.\w+)?`, String.raw`newfs_\w+`, 'mkswap', 'wipefs', 'fdisk', 'sfdisk', 'cfdisk', 'parted', 'gdisk', 'sgdisk', 'blkdiscard'),
  at(String.raw`diskutil${END}${ARGS}(?:erase\w*|zeroDisk|randomDisk|secureErase|partitionDisk|reformat|deleteContainer|deleteVolume)${END}`),
  // 关机、重启
  named('shutdown', 'reboot', 'poweroff', 'halt', 'telinit'),
  at(String.raw`init\s+[0-6s]${END}`),
  // 服务（sc stop、Stop-Service 那一类），以及 systemctl 的关机命令；macOS 上是 launchctl
  at(String.raw`systemctl${END}${ARGS}(?:stop|disable|mask|kill|isolate|poweroff|reboot|halt|suspend|hibernate)${END}`),
  at(String.raw`service\s+\S+\s+stop${END}`),
  at(String.raw`launchctl${END}${ARGS}(?:unload|bootout|stop|disable|remove|kill|reboot)${END}`),
  // 属主与权限（takeown、icacls /grant 那一类）。chmod 只拦递归：chmod +x 太常用；-R 与 -r（去掉读权限）要分大小写
  named('chown', 'chgrp', 'chattr', 'setfacl'),
  at(String.raw`chmod${END}${ARGS}(?:-[a-zA-Z]*R|--recursive)`, ''),
  // 结束进程（Stop-Process、taskkill）
  named('kill', 'pkill', 'killall'),
  // 清空定时任务；镜像同步时删掉目标里多出来的文件（robocopy /mir 那一类）
  at(String.raw`crontab${END}${ARGS}-\w*r`),
  at(String.raw`rsync${END}${ARGS}--(?:del|delete[\w-]*|remove-source-files)${END}`),
  // 名字绑定（Set-Alias、function 那一类）：常驻的 shell 里重绑一个名字之后，后面「只读」的命令（ls、cat）会静默跑别的东西。
  // trap … DEBUG 在每条命令之前跑，enable -f 从共享库装内建命令，hash -p 把名字绑到任意程序
  builtin('alias', 'enable', 'trap'),
  at(String.raw`hash${END}${ARGS}-\w*p`, ''),
  at(String.raw`function\s`, ''),
  // name() 写法的函数定义：括号后面要跟函数体的 { 或 (（可以换行另起）
  at(String.raw`[\w.:-]+\s*\(\s*\)\s*[{(]`),
];

// ---------- bash 看到的命令 ----------

/** 引号与 heredoc 里的字是死的：分隔符与空白换成 _，不再起命令位（rg "spawn|kill"、git commit -m "fix(alias): …"、
 *  curl 'http://x/?a=1&enable=1'）；别的字原样留下，引号包住的旗标照样认得出（"-R"、"--delete"）。 */
const inert = (s: string): string => s.replace(/[\s;|&(){}\x60]/g, '_');
/** 前面是词的开头：{ 与 } 只有单独成词才是分组，src/{a,b}、${HOME} 里的是展开。 */
const atWordStart = (out: string): boolean => out === '' || /[\s;|&(){}\x60]$/.test(out);
/** 引号里的字由 bash 再当命令解析一遍：sh -c、/bin/bash --login -c 的参数，eval 的参数。只看前面一小段，长命令里不会每个引号都从头扫。 */
const REPARSE = new RegExp(String.raw`(?:^|[\s${SEP}/])(?:${SHELL_C}|eval(?:\s+[^\s${SEP}]+)*)\s+$`, 'i');
/** 正文喂给 shell 当脚本跑的 heredoc：bash <<'EOF'、sudo sh -s <<EOF。 */
const SHELL_HEAD = new RegExp(String.raw`(?:^|[${SEP}])\s*(?:${KEYWORD}|${ASSIGN}|${WRAPPER})*${PATH}(?:ba|da|z|k)?sh${END}[^${SEP}]*$`, 'i');
const TAIL = 256;
/** 不加引号的 heredoc 正文里照样执行的部分：$( … )（两层括号以内）与反引号。 */
const LIVE_RE = /(\$\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)|\x60[^\x60]*\x60)/;

interface Heredoc { delim: string; strip: boolean; literal: boolean; script: boolean }

/** 按 bash 的读法过一遍命令，给危险规则看（view）：去掉引号与反斜杠（'r'm、r\m、"rm" 都是 rm），反斜杠加换行是续行，
 *  引号与 heredoc 里的字换成死的（inert）。双引号里的 $( … ) 与反引号照样执行，按命令留下。
 *  nested 是还要再当命令判一遍的字：sh -c 与 eval 的引号参数、喂给 shell 的 heredoc 正文、不加引号的 heredoc 里的 $( … )。
 *  都是原命令的一段，比原命令短，逐层判下去总会停。 */
function shellView(c: string): { view: string; nested: string[] } {
  const nested: string[] = [];
  const heredocs: Heredoc[] = [];
  let out = '';
  let i = 0;

  const singleQuoted = (): string => {
    const end = c.indexOf("'", i);
    const text = c.slice(i, end < 0 ? c.length : end);
    out += inert(text);
    i = end < 0 ? c.length : end + 1;
    return text;
  };
  const ansiQuoted = (): string => {
    const from = i;
    while (i < c.length && c[i] !== "'") i += c[i] === '\\' ? 2 : 1;
    const text = c.slice(from, i);
    out += inert(text);
    i++;
    return text;
  };
  const doubleQuoted = (): string => {
    const from = i;
    while (i < c.length && c[i] !== '"') {
      const ch = c[i];
      if (ch === '\\') {
        const next = c[i + 1] ?? '';
        i += 2;
        if (next !== '\n') out += inert('$`"\\'.includes(next) ? next : '\\' + next);
      } else if (ch === '`' || (ch === '$' && c[i + 1] === '(')) {
        const close = ch === '`' ? '`' : ')';
        out += ch === '`' ? '`' : '$(';
        i += ch === '`' ? 1 : 2;
        plain(close);
        out += close;
      } else {
        out += inert(ch);
        i++;
      }
    }
    const text = c.slice(from, i);
    i++;
    return text;
  };
  // 一行收完，接着读这一行里 << 起的 heredoc 正文。找不到收尾行就不当 heredoc，后面照常当命令看
  const bodies = (): void => {
    for (const h of heredocs.splice(0)) {
      let j = i;
      let end = -1;
      while (j <= c.length && end < 0) {
        const nl = c.indexOf('\n', j);
        const lineEnd = nl < 0 ? c.length : nl;
        const line = c.slice(j, lineEnd);
        if ((h.strip ? line.replace(/^\t+/, '') : line) === h.delim) end = j;
        j = lineEnd + 1;
      }
      if (end < 0) return;
      const body = c.slice(i, end);
      if (h.script) nested.push(body);
      if (h.literal) out += inert(body);
      else body.split(LIVE_RE).forEach((part, k) => { if (k % 2 === 1) nested.push(part); out += inert(part); });
      out += '\n';
      i = Math.min(j, c.length);
    }
  };
  // 不在引号里。stop 是 $( 或反引号的收尾，读到它为止
  const plain = (stop?: string): void => {
    let depth = 0;
    while (i < c.length) {
      const ch = c[i];
      if (ch === stop && depth === 0) { i++; return; }
      if (ch === '\\') {
        const next = c[i + 1] ?? '';
        i += 2;
        if (next !== '\n') out += /\s/.test(next) ? ' ' : inert(next);
        continue;
      }
      if (ch === "'" || ch === '"' || (ch === '$' && c[i + 1] === "'")) {
        const reparse = REPARSE.test(out.slice(-TAIL));
        let text: string;
        if (ch === '"') { i++; text = doubleQuoted(); }
        else if (ch === "'") { i++; text = singleQuoted(); }
        else { i += 2; text = ansiQuoted(); }
        if (reparse) nested.push(text);
        continue;
      }
      const here = ch === '<' && c[i + 1] === '<' && c[i + 2] !== '<'
        ? /^<<(-?)[ \t]*(?:'([^']*)'|"([^"]*)"|(\\?)([^\s;|&()<>'"]+))/.exec(c.slice(i)) : null;
      if (here !== null) {
        heredocs.push({ strip: here[1] === '-', delim: here[2] ?? here[3] ?? here[5], literal: here[5] === undefined || here[4] === '\\', script: SHELL_HEAD.test(out.slice(-TAIL)) });
        out += '<<_';
        i += here[0].length;
        continue;
      }
      i++;
      if (ch === '\n' && heredocs.length > 0) { out += '\n'; bodies(); continue; }
      if ((ch === '{' || ch === '}') && !atWordStart(out)) { out += '_'; continue; }
      if (ch === '`') { out += '`'; plain('`'); out += '`'; continue; }
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      out += ch;
    }
  };

  plain();
  return { view: out, nested };
}

function matchesBashDanger(c: string): boolean {
  const { view, nested } = shellView(c);
  return DANGER.some(r => r.test(view)) || nested.some(n => matchesBashDanger(n));
}

/** 驱动把命令交给 bash 时 NUL 被丢掉（DRIVER_BASH 解码命令那一步），判的是丢掉之后的命令：r\0m 就是 rm。 */
const asRun = (command: string): string => command.replace(/\0/g, '').trim();

// ---------- 只读免批 ----------

/** 只读免批白名单。比 PowerShell 那份多收了 head、tail、wc、grep 这几个 bash 上查东西的常用命令；不收的：
 *  ps（列出别的进程的命令行，里面可能有密码）、tree（-o 写文件，-R 配 -H 在每层目录写网页）、file（-C 写魔数文件）、
 *  hostname 与 date（带参数是改主机名、改时间）、echo 与 env（把环境变量原样打出来）、find（-exec、-delete）。 */
const READONLY = new Set([
  'ls', 'dir', 'cat', 'head', 'tail', 'wc', 'grep', 'rg', 'stat', 'du', 'df',
  'pwd', 'whoami', 'id', 'uname', 'which', 'type', 'realpath',
  // 多段命令：还要过 permissions.ts 的二段式规则表
  'git', 'npm', 'node', 'python', 'python3',
]);
/** 管道右侧的纯过滤命令。uniq 不收：第二个位置参数是输出文件。 */
const PIPE_FILTERS = new Set(['grep', 'rg', 'head', 'tail', 'wc', 'sort', 'cut']);
/** 白名单命令里带上就会写文件或执行程序的参数：sort 的 -o / --output 写文件，--compress-program 执行程序（长参数可以只写前缀）。 */
const UNSAFE_ARGS: Record<string, (token: string) => boolean> = {
  sort: t => /^-[a-zA-Z]*o/.test(t) || /^--(?:o|co)/.test(t),
};
/** 有执行或写文件旗标的命令（rg --pre、git --output、sort -o）：参数里打头就是通配的词（*、*.ts、--p*）会展开成工作区里
 *  叫 --pre=sh 这种名字的文件，bash 把它当旗标交过去。 */
const GLOB_FLAG_HEADS = new Set(['rg', 'git', 'sort']);
const LEADING_GLOB_RE = /^(?:-[^/*?]*)?[*?]/;
/** 结构上拒绝的字符：PowerShell 那份之外再拒 $ 与反斜杠。bash 里任何 $NAME 都可能是环境变量（cat $OPENAI_API_KEY 的报错就把值带了出来），
 *  反斜杠是转义。| 不在此列，由管道切分处理。 */
const FORBIDDEN = [';', '&', '`', '(', ')', '<', '>', '{', '}', '\n', '\r', '$', '\\'];

/** 引号外的字：通配只在这里展开。只读判定已经保证引号配对、没有反斜杠，按引号切就是 bash 的切法。 */
const outsideQuotes = (c: string): string => c.replace(/"[^"]*"|'[^']*'/g, 'q');

/** 只读命令点到这些地方仍要询问，补在 permissions.ts 的 asksEvenIfReadonly 之外：
 *  词首的 ~（~、~/x、~user，PowerShell 那份只认 ~/ 和 ~\）；/proc（/proc/self/environ 就是环境变量）与 /dev（设备），
 *  含 /./proc、//proc 这样的写法；根目录本身（grep -r 从 / 起会扫进 /proc）；.config 与 .local（数据根、日志与工作区所在，
 *  对应 Windows 上的 AppData）。 */
const BASH_ASK = [
  /(?:^|[\s"'=:])~/,
  /(?:^|[\s"'=:])(?:\/\.?)*\/(?:proc|dev)(?![\w.-])/,
  /(?:^|[\s"'=:])(?:\/\.?)+(?=[\s"']|$)/,
  /(?:^|[\s"'=:/])\.(?:config|local)(?![\w.-])/,
];
/** 引号外的通配点到的地方：.* 与 .? 在 bash 5.2 以前也匹配 ..（macOS 自带的 3.2、Ubuntu 22.04 的 5.1）；
 *  根下第一层就用通配（/pro?、/p*、/*）。 */
const BASH_GLOB_ASK = [
  /(?:^|[\s/])\.[*?]/,
  /(?:^|\s)\/+[^\s/]*[*?]/,
];

function readonlySegment(segment: string, allowed: Set<string>): boolean {
  const c = segment.trim();
  if (c === '' || FORBIDDEN.some(ch => c.includes(ch)) || !readonlyQuotesSafe(c)) return false;
  // 引号外的 [ 是字符类通配：/[p]roc、Desk[M]inis、.[.] 绕得过按字认的路径规则，只读查询用不着它
  const bare = outsideQuotes(c);
  if (bare.includes('[')) return false;
  const tokens = c.split(/\s+/);
  if (tokens.some(flagTokenUnsafe)) return false;
  // bash 分大小写：LS 不是 ls（macOS 上找得到也只是多问一次）
  const head = tokens[0];
  if (!allowed.has(head)) return false;
  const unsafe = UNSAFE_ARGS[head];
  if (unsafe !== undefined && tokens.slice(1).some(unsafe)) return false;
  if (GLOB_FLAG_HEADS.has(head) && bare.split(/\s+/).slice(1).some(t => LEADING_GLOB_RE.test(t))) return false;
  return secondTokenRulesAllow(head, tokens.slice(1));
}

/** 只读免批判定：第一段在白名单里，管道右侧至多两段纯过滤命令。 */
export function isReadonlyBashCommand(command: string): boolean {
  const c = asRun(command);
  if (c === '' || !readonlyQuotesSafe(c)) return false;
  const segments = splitTopLevelPipes(c);
  if (segments.length > 3) return false;
  return readonlySegment(segments[0], READONLY) && segments.slice(1).every(s => readonlySegment(s, PIPE_FILTERS));
}

function asksEvenIfReadonlyBash(c: string): boolean {
  const joined = c.replace(/["']/g, '');
  const bare = outsideQuotes(c);
  return asksEvenIfReadonly(c) || BASH_ASK.some(re => re.test(c) || re.test(joined)) || BASH_GLOB_ASK.some(re => re.test(bare));
}

export function classifyBashCommand(command: string): CommandClass {
  const c = asRun(command);
  if (matchesBashDanger(c)) return 'danger';
  if (isReadonlyBashCommand(c)) return asksEvenIfReadonlyBash(c) ? 'gated' : 'readonly';
  return 'gated';
}

export const BASH_RULES: ShellRules = { classify: classifyBashCommand, isReadonly: isReadonlyBashCommand };

/** 宿主上执行命令的是哪种 shell，就按哪套规则判：Windows 上是 PowerShell（permissions.ts），别的平台是 bash。 */
export function shellRulesFor(platform: string): ShellRules {
  return platform === 'win32' ? POWERSHELL_RULES : BASH_RULES;
}
