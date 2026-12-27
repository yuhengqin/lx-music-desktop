#include <unistd.h>

// libSystem 导出此可变参数函数，但 SDK 没有公开声明。仅在 XPC 验证目标使用。
// SANDBOX_FILTER_GLOBAL_NAME = 2。只查询策略，不发起 Mach 服务连接。
extern int sandbox_check(pid_t, const char *, int, ...);
static inline int LXSourceSandboxDeniesLookup(void) {
    return sandbox_check(getpid(), "mach-lookup", 2, "com.lxmusic.native.validation.forbidden") == 1;
}
