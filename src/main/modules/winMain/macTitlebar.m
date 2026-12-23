#import <AppKit/AppKit.h>
#include <node_api.h>

// 原生全屏时 AppKit 把标题栏移到独立窗口，网页的安全区和主窗口尺寸都可能不变。
static CGFloat topInset(NSWindow *window) {
  NSButton *button = [window standardWindowButton:NSWindowCloseButton];
  NSWindow *bar = button.window;
  if (!bar.isVisible || bar.alphaValue == 0 || button.isHiddenOrHasHiddenAncestor) return 0;

  NSView *content = window.contentView;
  NSRect page = [window convertRectToScreen:[content convertRect:content.bounds toView:nil]];
  NSRect title = bar.frame;
  if (bar == window) {
    NSView *titleView = button.superview;
    title = [bar convertRectToScreen:[titleView convertRect:titleView.visibleRect toView:nil]];
  }
  // 菜单栏也可能覆盖网页，按标题栏下沿到网页顶端的距离避让。
  return NSIntersectsRect(page, title) ? ceil(NSMaxY(page) - NSMinY(title)) : 0;
}

static NSWindow *getWindow(napi_env env, napi_value arg) {
  int64_t number;
  if (![NSThread isMainThread] || napi_get_value_int64(env, arg, &number) != napi_ok) {
    napi_throw_type_error(env, NULL, "Expected a window number on the main thread");
    return nil;
  }
  NSWindow *window = [NSApp windowWithWindowNumber:number];
  if (!window) napi_throw_error(env, NULL, "Cannot find the main window");
  return window;
}

static napi_value measure(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value arg, result;
  napi_get_cb_info(env, info, &argc, &arg, NULL, NULL);
  NSWindow *window = getWindow(env, arg);
  if (!window) return NULL;
  napi_create_double(env, topInset(window), &result);
  return result;
}

static napi_value setTitleVisible(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  bool visible;
  napi_get_cb_info(env, info, &argc, args, NULL, NULL);
  NSWindow *window = getWindow(env, args[0]);
  if (!window) return NULL;
  if (napi_get_value_bool(env, args[1], &visible) != napi_ok) {
    napi_throw_type_error(env, NULL, "Expected a boolean for title visibility");
    return NULL;
  }
  window.titleVisibility = visible ? NSWindowTitleVisible : NSWindowTitleHidden;
  return NULL;
}

NAPI_MODULE_INIT() {
  napi_property_descriptor methods[] = {
    { .utf8name = "measure", .method = measure },
    { .utf8name = "setTitleVisible", .method = setTitleVisible },
  };
  napi_define_properties(env, exports, 2, methods);
  return exports;
}
