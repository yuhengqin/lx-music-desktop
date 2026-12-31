import Foundation
import JavaScriptCore
import Testing
@testable import LXSource
@testable import LXSourceHostRuntime

extension SourceHostEngine {
    func load(_ text: String = "void 0", generation: UInt64 = 1) -> HostResult {
        perform(.loadScript(generation: generation, scriptId: "synthetic", source: text))
    }

    func evaluate(_ text: String, generation: UInt64 = 1) -> HostResult {
        perform(.evaluate(generation: generation, requestId: UUID().uuidString,
                          expressionOrAction: text, timeout: 1_000))
    }

    func check(_ body: String, sourceLocation: SourceLocation = #_sourceLocation) {
        let result = evaluate("(() => { \(body) })()")
        #expect(result == .json(Data("true".utf8)), sourceLocation: sourceLocation)
    }
}

@Test("裸 JSContext 能力对照与两个策略下的存在性探测")
func runtimePresence() throws {
    let bare = try #require(JSContext())
    let browser = "['window','document','fetch','XMLHttpRequest','WebSocket'].map(k => typeof globalThis[k])"
    #expect(bare.evaluateScript(browser).toString() == "undefined,undefined,undefined,undefined,undefined")
    #expect(bare.evaluateScript("""
        ['setTimeout','clearTimeout','setInterval','clearInterval','queueMicrotask','URL','URLSearchParams',
         'TextEncoder','TextDecoder','atob','btoa','AbortController','AbortSignal','crypto','MutationObserver',
         'AsyncLocalStorage','AsyncContext'].every(k => typeof globalThis[k] === 'undefined')
        """).toBool())
    #expect(bare.evaluateScript("typeof console === 'object' && !!(Promise && BigInt && Uint8Array)").toBool())
    for policy in [SourceGlobalPolicy.minimal, .probe] {
        let engine = SourceHostEngine(policy: policy)
        try #require(engine.load() == .done)
        let expected = policy == .minimal
          ? "undefined,undefined,undefined,undefined,undefined"
          : "object,object,function,function,function"
        engine.check("return \(browser).join(',') === '\(expected)'")
        engine.check("""
            return lx === globalThis.lx && Object.keys(lx).join() === 'utils' &&
              ['Buffer','require','process','ObjC','FileManager','NSFileManager','URLSession','utility',
                'navigator','WebTransport','EventSource','Worker','importScripts','localStorage','location',
                'AsyncLocalStorage','AsyncContext','requestId','signal','schedule','canonicalHost','random']
              .every(k => !(k in globalThis))
            """)
        engine.check("""
            let coerced = false
            console.log({toString(){ coerced = true }})
            console.error('synthetic')
            return !coerced && Object.keys(crypto).join() === 'getRandomValues'
            """)
    }
}

@Test("网络全局调用明确失败，探测模式在读取地址之前拒绝")
func runtimeBlockedNetwork() throws {
    for policy in [SourceGlobalPolicy.minimal, .probe] {
        let engine = SourceHostEngine(policy: policy)
        try #require(engine.load() == .done)
        let expected = policy == .minimal ? "ReferenceError" : "SecurityError"
        for call in ["fetch('https://example.invalid')", "new XMLHttpRequest()",
                     "new WebSocket('wss://example.invalid')", "new EventSource('https://example.invalid')"] {
            #expect(engine.evaluate(call) == .failure(.scriptException))
            let name = call.contains("EventSource") ? "ReferenceError" : expected
            engine.check("try { \(call); return false } catch (e) { return e.name === '\(name)' }")
        }
        if policy == .probe {
            engine.check("""
                let read = false
                const address = { toString(){ read = true; return 'https://example.invalid' } }
                try { window.fetch(address) } catch (e) { return !read && e.name === 'SecurityError' }
                return false
                """)
        }
    }
}

@Test("需要 DOM 或隔离 WebKit 评估的样本在两种模式均失败")
func runtimeDOM() throws {
    for policy in [SourceGlobalPolicy.minimal, .probe] {
        let engine = SourceHostEngine(policy: policy)
        try #require(engine.load() == .done)
        for call in ["document.createElement('script')", "document.querySelector('body')",
                     "new MutationObserver(() => {})", "window.document.createElement('a')"] {
            #expect(engine.evaluate(call) == .failure(.scriptException))
        }
        if policy == .probe {
            engine.check("try { document.querySelector('body') } catch(e) { return e.name === 'NotSupportedError' }")
        }
    }
}

@Test("UTF-8 编码、非 BMP、孤立代理、截断和字节视图")
func runtimeText() throws {
    let engine = SourceHostEngine()
    try #require(engine.load() == .done)
    engine.check(#"""
        const enc = new TextEncoder(), dec = new TextDecoder(' UTF8 ')
        const data = enc.encode('A中\u{20000}\ud800')
        const out = new Uint8Array(7)
        const partial = enc.encodeInto('A中\u{20000}', out)
        return data.join() === '65,228,184,173,240,160,128,128,239,191,189'
          && dec.decode(data.buffer) === 'A中\u{20000}\ufffd'
          && dec.decode(new DataView(data.buffer, 1, 3)) === '中'
          && partial.written === 4 && partial.read === 2 && out[4] === 0
          && enc.encoding === 'utf-8' && dec.encoding === 'utf-8'
          && enc.encode().length === 0 && dec.decode() === ''
        """#)
    engine.check("""
        try { new TextDecoder('gbk') } catch (e) { return e instanceof RangeError }
        """)
    engine.check("""
        try { new TextDecoder().decode([65]) } catch (e) { return e instanceof TypeError }
        """)
}

@Test("UTF-8 非法序列、fatal、跨块 BOM、流结尾和重置")
func runtimeDecodeStream() throws {
    let engine = SourceHostEngine()
    try #require(engine.load() == .done)
    engine.check(#"""
        const soft = new TextDecoder(), hard = new TextDecoder('utf-8', {fatal:true})
        const invalid = [ [[0xc0,0x80],2], [[0xed,0xa0,0x80],3], [[0xf4,0x90,0x80,0x80],4],
                          [[0xe4,0xb8],1], [[0x80],1] ]
        return invalid.every(([data, n]) => {
          const bytes = Uint8Array.from(data)
          if (soft.decode(bytes) !== '\ufffd'.repeat(n)) return false
          try { hard.decode(bytes) } catch(e) { return e instanceof TypeError }
          return false
        }) && soft.decode(Uint8Array.of(0xe4,0xb8,65)) === '\ufffdA'
        """#)
    engine.check(#"""
        const d = new TextDecoder(), s = {stream:true}, u = Uint8Array.of.bind(Uint8Array)
        const hard = new TextDecoder('utf8',{fatal:true})
        hard.decode(u(0xf0,0xa0),s)
        try { hard.decode(); return false } catch (e) { if (!(e instanceof TypeError)) return false }
        return d.decode(u(0xef),s) === '' && d.decode(u(0xbb,0xbf,0xf0),s) === ''
          && d.decode(u(0xa0,0x80,0x80),s) === '\u{20000}' && d.decode(u(0xef,0xbb,0xbf)) === '\ufeff'
          && d.decode(u(0xef,0xbb,0xbf,65)) === 'A' && d.decode(u(0xc2),s) === '' && d.decode() === '\ufffd'
          && new TextDecoder('utf-8',{ignoreBOM:true}).decode(u(0xef,0xbb,0xbf)) === '\ufeff'
          && hard.decode(u(65)) === 'A'
        """#)
}

@Test("URL 规范化、相对路径、IPv6、IDNA、端口和非法输入")
func runtimeURL() throws {
    let engine = SourceHostEngine()
    try #require(engine.load() == .done)
    engine.check("""
        const url = new URL('../中 x?q=a b%20c#片', 'HTTPS://EXAMPLE.invalid:443/a/b')
        const ip = new URL('http://[2001:0db8:0:0::1]:8080/a%2Fb')
        return url.protocol === 'https:' && url.host === 'example.invalid' && url.port === ''
          && url.pathname === '/%E4%B8%AD%20x' && url.searchParams.get('q') === 'a b c'
          && url.href === 'https://example.invalid/%E4%B8%AD%20x?q=a%20b%20c#%E7%89%87'
          && ip.host === '[2001:db8::1]:8080' && ip.port === '8080' && ip.hostname === '[2001:db8::1]'
          && ip.origin === 'http://[2001:db8::1]:8080' && ip.pathname === '/a%2Fb'
          && new URL('https://例子.invalid').href === 'https://xn--fsqu00a.invalid/'
          && new URL('http://127.1').hostname === '127.0.0.1'
          && new URL('http://[::ffff:192.0.2.1]').hostname === '[::ffff:c000:201]'
          && new URL('file:///synthetic').protocol === 'file:'
        """)
    engine.check("""
        return ['bad url','https://','http://[::','https://[bad]','http://[::1\\0bad]/','https://a b/',
                'http://x:65536','https://x:-1','http://x:abc','http://256.1.1.1','https://%00/']
          .every(input => { try { new URL(input) } catch(e) { return e instanceof TypeError } return false })
        """)
}

@Test("URLSearchParams 多值、有序遍历、表单编解码和 URL 双向同步")
func runtimeQuery() throws {
    let engine = SourceHostEngine()
    try #require(engine.load() == .done)
    engine.check(#"""
        const u = new URL('https://demo.invalid/?x=a+b&x=a%20b&empty&y=%2B#keep')
        const p = u.searchParams
        if (p.getAll('x').join() !== 'a b,a b' || p.get('empty') !== '' || p.get('y') !== '+') return false
        p.set('x', '中 ~!*')
        p.delete('empty')
        p.append('x', 'a+b')
        if (u.search !== '?x=%E4%B8%AD+%7E%21*&y=%2B&x=a%2Bb' || u.hash !== '#keep') return false
        u.search = '?x=1&x=2&x=3'
        p.delete('x','2')
        const q = new URLSearchParams([['b','+'],['a','x y'],['a','z']])
        q.sort()
        return p === u.searchParams && p.size === 2 && p.has('x','3') && !p.has('x','2')
          && String(u) === 'https://demo.invalid/?x=1&x=3#keep'
          && [...q.keys()].join() === 'a,a,b' && String(q) === 'a=x+y&a=z&b=%2B'
          && new URLSearchParams('?bad=%ff%zz').get('bad') === '\ufffd%zz'
          && new URLSearchParams({a:'x y'}).toString() === 'a=x+y'
        """#)
}

@Test("Latin-1 Base64 往返、空白、补位和非法字符")
func runtimeBase64() throws {
    let engine = SourceHostEngine()
    try #require(engine.load() == .done)
    engine.check(#"""
        const all = String.fromCharCode(...Array.from({length:256}, (_,i) => i))
        return atob(btoa(all)) === all && btoa('') === '' && atob('') === ''
          && btoa('a') === 'YQ==' && btoa('ab') === 'YWI=' && btoa('abc') === 'YWJj'
          && atob('YQ') === 'a' && atob(' Y\tW\nI= ') === 'ab'
          && ['=','a','A===','YQ=','Y=Q=','-___','YQ==\u00a0','中'].every(s => {
            try { atob(s) } catch(e) { return e.name === 'InvalidCharacterError' }
            return false
          })
        """#)
    engine.check("try { btoa('中') } catch(e) { return e.name === 'InvalidCharacterError' }")
}

@Test("AbortSignal 首次原因、顺序、移除、幂等、迟到监听和异常隔离")
func runtimeAbort() throws {
    let engine = SourceHostEngine()
    try #require(engine.load() == .done)
    engine.check("""
        const c = new AbortController(), s = c.signal, calls = [], reason = { id: 1 }
        if (s.aborted || s.reason !== undefined) return false
        const removed = () => calls.push('removed')
        const first = function(e) {
          if (this === s && e.target === s && e.type === 'abort' && s.aborted) calls.push('first')
          s.removeEventListener('abort', removed)
          c.abort('again')
        }
        s.addEventListener('abort', first, {once:true})
        s.addEventListener('abort', first)
        s.addEventListener('abort', removed)
        s.onabort = () => calls.push('middle')
        s.addEventListener('abort', () => { throw 1 })
        s.addEventListener('abort', {handleEvent(){calls.push('last')}})
        c.abort(reason)
        s.addEventListener('abort', removed)
        c.abort('late')
        const late = AbortSignal.abort()
        late.addEventListener('abort', removed)
        try { s.throwIfAborted() } catch (e) {
          return e === reason && calls.join() === 'first,middle,last' && s.reason === reason && late.aborted
            && late.reason.name === 'AbortError' && AbortSignal.abort(null).reason === null
        }
        """)
    #expect(engine.timerStatistics.errors == 1)
}

@Test("系统随机数只接受整数视图，遵守视图偏移和 65536 字节上限")
func runtimeRandom() throws {
    let engine = SourceHostEngine()
    try #require(engine.load() == .done)
    engine.check("""
        const bytes = new Uint8Array(66), view = bytes.subarray(1,65), ints = new Int32Array(16)
        const fill = x => crypto.getRandomValues(x) === x && x.some(v => v !== 0)
        return fill(view) && bytes[0] === 0 && bytes[65] === 0 && fill(ints)
          && fill(new Uint8Array(65536)) && fill(new Uint8ClampedArray(32))
          && crypto.getRandomValues(new Uint8Array()).length === 0
        """)
    engine.check("""
        const bad = [new Float32Array(4), new DataView(new ArrayBuffer(1)), new ArrayBuffer(8),
          {[Symbol.toStringTag]:'Uint8Array'}, [], null]
        if (!bad.every(x => {
          try { crypto.getRandomValues(x) } catch(e) { return e.name === 'TypeMismatchError' }
          return false
        })) return false
        const large = new Uint32Array(16385)
        Object.defineProperty(large, 'byteLength', {value:1})
        try { crypto.getRandomValues(large) } catch (e) {
          return e.name === 'QuotaExceededError' && large.every(n => n === 0)
        }
        """)
}

@Test("URL 属性赋值规范化，查询方法区分缺参和显式 undefined")
func runtimeURLSetters() throws {
    let engine = SourceHostEngine()
    try #require(engine.load() == .done)
    engine.check(#"""
        const u = new URL('http://host.invalid/'), p = u.searchParams
        u.pathname = 'a\\b'
        u.search = '?a=x\ny&b=\tc\r'
        if (u.href !== 'http://host.invalid/a/b?a=xy&b=c' || p.get('a') !== 'xy') return false
        u.pathname = '\\\ta\r\\b\n'
        u.hash = '#x\ty\r\n'
        if (u.pathname !== '/a/b' || u.hash !== '#xy') return false
        for (const action of [() => p.append('foo'), () => p.set('foo'), () => p.delete(),
                              () => p.get(), () => p.getAll(), () => p.has()]) {
          try { action(); return false } catch (e) { if (!(e instanceof TypeError)) return false }
        }
        if (u.search !== '?a=xy&b=c') return false
        p.append('foo', undefined)
        return p.get('foo') === 'undefined'
        """#)
}

@Test("关联 AbortSignal 拒绝已中止注册，派发前和派发中均能移除")
func runtimeListenerSignal() throws {
    let engine = SourceHostEngine()
    try #require(engine.load() == .done)
    engine.check("""
        const target = new AbortController(), s = target.signal, calls = []
        const before = new AbortController(), during = new AbortController(), active = new AbortController()
        const add = (name, signal) => s.addEventListener('abort', () => calls.push(name), {signal})
        add('past', AbortSignal.abort())
        add('before', before.signal)
        s.addEventListener('abort', () => during.abort())
        add('during', during.signal)
        add('active', active.signal)
        add('self', s)
        const again = () => calls.push('again')
        s.addEventListener('abort', again, {signal:before.signal})
        s.removeEventListener('abort', again)
        s.addEventListener('abort', again, {signal:active.signal})
        before.signal.onabort = () => target.abort()
        before.abort()
        active.abort()
        return calls.join() === 'active,again'
        """)
}

@Test("探测模式 document 拒绝属性、原型、可扩展性和枚举反射操作")
func runtimeDOMReflection() throws {
    let engine = SourceHostEngine(policy: .probe)
    try #require(engine.load() == .done)
    engine.check("""
        const d = document
        return [() => Reflect.defineProperty(d,'x',{value:1}), () => Reflect.deleteProperty(d,'x'),
                () => Reflect.getOwnPropertyDescriptor(d,'x'), () => Reflect.ownKeys(d),
                () => Reflect.getPrototypeOf(d), () => Reflect.setPrototypeOf(d,null),
                () => Reflect.isExtensible(d), () => Reflect.preventExtensions(d),
                () => Reflect.get(d,'x'), () => Reflect.set(d,'x',1), () => Reflect.has(d,'x')]
          .every(action => {
            try { action() } catch(e) { return e.name === 'NotSupportedError' }
            return false
          })
        """)
}
