# P0-03 双端共享样本

从仓库根目录运行。生成和校验只需 Node.js 内置模块、系统 `mktemp`、`/usr/bin/iconv` 和 `/opt/homebrew/bin/` 下的 `ffmpeg`、`ffprobe`。冻结清单使用 Apple Silicon、Node.js 26.15.0、FFmpeg 9.1（Homebrew 9.1_1）。无需安装 Electron 依赖或连接外网。音频均为本地合成信号。

```sh
F=native-macos/Tests/Fixtures
node "$F/verify_fixtures.mjs"

# 留一份完整数据供双端共用，目录由调用方管理
out=$(mktemp -d)
node "$F/generate_fixtures.mjs" --seed 20261226 --full --out "$out"
cmp "$F/manifest.json" "$out/manifest.json"
node "$F/http_fixture_server.mjs" "$out"
```

服务仅监听 `127.0.0.1` 随机端口，启动时打印基址，按 Ctrl-C 关闭。自检自行创建和清理两个独立临时目录，关闭测试服务。若沙盒拒绝监听（`listen EPERM`），自检明确标记 TCP 未验证，以 `duplexPair` 连接同一 Node HTTP 客户端和服务端，继续校验 HTTP 报文。验收实际端口时需在允许回环监听的环境看到 `HTTP TCP 回环`。

生成器只接受空目录或新目录，种子必须是旧版 `tests/library-perf-fixture.cjs` 的 `20261226`。单档生成可将 `--full` 换成 `--size 0`、`--size 1000`、`--size 10000` 或 `--size 50000`，其他共享样本照常生成。参数非法或目标非空时退出非零。全量输出约 24.3 MiB，双次自检需约 49 MiB 临时空间。只跟踪小型脚本、场景 JSON 和清单。

## 目录和数据约定

| 输出路径 | 使用方法 |
| --- | --- |
| `library/{0,1000,10000,50000}.json` | 每档独立装载一个原版 `b0List(size)` 长文本歌单，根对象为歌单，`list` 为有序曲目。各档共用歌单 ID，不要合并导入。空库档的曲目数为 0。 |
| `library/releases.json` | 两张短文本歌单，各 12 首。第二首均为 `wy_1`，专辑不同。单独装载这组歌单做跨单对照。 |
| `library-edge-cases.json` | `tracks` 含多语言、数字和文本 ID、缺字段、本地文件。保留 JSON 原始类型及字段缺省。按 `insertions` 数组顺序追加到空插播队列，用 `listId + id` 查上面的短歌单，以 `entryId` 区分重复项。 |
| `expected-events.json` | 夹具层的有序动作、事件、请求数和文件结果，供两端适配器对照。冷播、仅地址缓存命中、首源失败后换源、410 终止、快速切歌各自独立。计数按一次完整媒体 GET、无额外探测或隐式重试计算。事件只描述预期顺序，未规定 LXDomain 接口，也不包含实测时间。 |
| `runtime/{20,120,180}.wav` | 对齐 `tests/runtime-perf.cjs` 的 `signal`，单声道 8 kHz PCM16。依次用于 P1、默认播放和持续播放。需要 a.wav、b.wav 等文件时在隔离目录复制同一档内容。 |
| `audio/index.json` | 每项含相对路径、编码、采样率、声道数、预期解码帧数，覆盖矩阵、内嵌样本和播放基准。 |
| `http-scenarios.json`、`script-scenarios.json`、`scripts/*.js` | HTTP 路由与地址限制、脚本主体及期望分类、生成的可导入脚本。 |
| `manifest.json` | 版本、固定种子和按相对路径排序的 SHA-256。排除清单自身。单档清单只列实际生成的文件。 |

路径相对于输出根目录。边界样本的本地文件在加载时解析到该目录，同步替换路径型 `id`、`meta.songId` 和 `meta.filePath`，保留缺失字段。旧版批量数据中的 `/synthetic/` 仅用于身份对照，无需读取磁盘。清单与数据中不写入临时目录、端口或运行耗时。

## 音频与附件

矩阵是 440 Hz、1 秒的双声道测试音。各采样率均要求每声道实际解码帧数等于采样率。

| 扩展名 | 编码器 | kHz | 文件数 |
| --- | --- | --- | ---: |
| wav | pcm_s16le | 44.1、48、96 | 3 |
| mp3 | libmp3lame | 44.1、48 | 2 |
| flac | flac | 44.1、48、96 | 3 |
| m4a | aac | 44.1、48、96 | 3 |
| ogg、oga | vorbis | 44.1、48、96 | 6 |
| ogg、oga | libopus | 48 | 2 |
| ogg、oga | flac | 44.1、48、96 | 6 |

本机 `ffmpeg -hide_banner -encoders` 显示 `A..X.D vorbis`、`A....D libopus`、`A....D libmp3lame`，未列出 `libvorbis`。固定使用内置 Vorbis 加 `-strict experimental`。在三档目标采样率中，`-h encoder=libmp3lame` 不含 96 kHz，`-h encoder=libopus` 仅支持 48 kHz。Opus 流时长含 312 帧预跳，显示 1.0065 秒，解码仍为 48,000 帧。OGG 和 OGA 使用同一封装，按两种扩展名分别测试导入。

- `中文 空格 #1.wav` 配同名 JPEG 和 UTF-8 LRC，`编码.wav` 配 PNG 和 GBK LRC，二者解码文本相同。
- `逐字.wav` 只配同名 KRC，预期逐字文本为 `[00:00.000]<0,500>测<500,500>试`。`复合.wav` 配含 `[awlrc:...]` 的 LRC。`内嵌.flac` 自带标题、PNG 和同一复合歌词，避免外置歌词优先读取。
- `broken.flac`、`truncated.wav`、`empty.wav` 分别为无效内容、声明长度大于文件长度、零字节。`missing.wav` 刻意不创建。

## 脚本与网络

合法脚本声明五个平台的 `musicUrl`（128k），本地另含 `lyric`、`pic`。取址输入使用 `info.musicInfo.songmid` 或 `id`。取消样本沿用旧版测试的 `info.id`，并发发出 `preload` 和 `play`，等跨过 await 且两个请求都挂起后，仅取消前者。脚本超时样本等待 21 秒。自检使用虚拟定时器和模拟回调，分别检查初始化失败、非法返回、仅探测、依赖 DOM、三种直连 API 缺失等行为。真实宿主限制和 20 秒计时另验。

脚本只引用 `.invalid`。双端重放时在 URL 校验通过后由测试传输层把 `media.example.invalid`、`source.example.invalid` 的路径和查询交给本地服务。不要让脚本直连回环地址，保留 `requestGuard`。直连 API 样本及非法地址只在禁网宿主中检查，不转发。

- `/media.wav` 返回完整 WAV 或单段 Range 206，非法范围返回 416。`/delayed` 延迟首字节，`/slow` 逐块发送，`/interrupted` 先写出 8192 字节，50 ms 后断连，允许按实际偏移续传。`/interrupted?immediate` 立即断连，用于覆盖首块尚未交付的竞态，`/timeout` 延迟 61 秒。自检用 100 ms 客户端中止验证等待路径。
- `/redirect301`、`/redirect302` 指向媒体，禁止自动跟随。`/expired403`、`/missing`、`/expired410`、`/error` 分别返回 403、404、410、500。
- `/limit` 恰好 5 MiB，`/oversize` 多 1 字节且声明长度，`/chunked` 同样超限且无长度头。自检调用旧版地址、超时和响应大小校验函数。
- `/source/{preload,play}` 返回固定取址文本，`/cover.png` 返回封面。脚本取址与媒体请求分开统计。

## 一致性

自检重算两棵目录下每个文件的 SHA-256，包括预期事件和清单，再与仓库清单核对。全量清单自身 SHA-256 为 `b743d9458fbdbe25225c227ce937c7ad069c0bba621e3173e485a0049ba3ec24`。编码使用单线程、`-bitexact -fflags +bitexact`，本机两次封装逐字节一致。自检还用 ffprobe 核对流信息，用 ffmpeg 完整解码到 PCM16，检查帧数、非静音、双次 PCM 哈希及无损格式与 WAV 的一致性。其他工具链版本可能改变编码字节，清单差异会报错，不自动更新基准。
