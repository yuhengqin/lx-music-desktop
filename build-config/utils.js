const path = require('node:path')
const { NormalModuleReplacementPlugin } = require('webpack')
const MiniCssExtractPlugin = require('mini-css-extract-plugin')
const cssLoaderConfig = require('./css-loader.config')
const chalk = require('chalk')

// 只替换 Needle 内部的 require('url')，其他模块继续使用 Node 内置模块。
const needleLib = path.dirname(require.resolve('needle'))
exports.needleUrlPlugin = new NormalModuleReplacementPlugin(/^url$/, resource => {
  if (resource.context !== needleLib) return
  resource.request = require.resolve('../src/common/utils/needleUrl')
  // electron-renderer 的内置模块外置规则直接读取依赖上的原请求。
  resource.dependencies[0].request = resource.request
})

// merge css-loader
exports.mergeCSSLoader = beforeLoader => {
  const loader = [
    // 这里匹配 `<style module>`
    {
      resourceQuery: /module/,
      use: [
        {
          loader: MiniCssExtractPlugin.loader,
          options: {
            esModule: false,
          },
        },
        {
          loader: 'css-loader',
          options: cssLoaderConfig,
        },
        'postcss-loader',
      ],
    },
    // 这里匹配普通的 `<style>` 或 `<style scoped>`
    {
      use: [
        {
          loader: MiniCssExtractPlugin.loader,
          options: {
            esModule: false,
          },
        },
        {
          loader: 'css-loader',
          options: {
            esModule: false,
          },
        },
        'postcss-loader',
      ],
    },
  ]
  if (beforeLoader) {
    loader[0].use.push(beforeLoader)
    loader[1].use.push(beforeLoader)
  }
  return loader
}

exports.logStats = (proc, data) => {
  let log = ''

  log += chalk.yellow.bold(`${proc} Process：`)
  log += '\n'

  if (typeof data === 'object') {
    data.toString({
      colors: true,
      chunks: false,
    }).split(/\r?\n/).forEach(line => {
      log += '  ' + line + '\n'
    })
  } else {
    log += `  ${data}\n`
  }

  console.log(log)
}

exports.createFilesystemCache = (targetName, mode, extraDeps = []) => ({
  type: 'filesystem',
  name: `${targetName}-${mode}`,
  cacheDirectory: path.resolve(__dirname, '../node_modules/.cache/webpack'),
  buildDependencies: {
    config: [
      path.join(__dirname, 'utils.js'),
      path.join(__dirname, 'webpack-build-config.js'),
      ...extraDeps,
    ],
  },
})

exports.debounce = (fn, delay = 100) => {
  let timer = null
  let _args
  return (...args) => {
    _args = args
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      fn(..._args)
    }, delay)
  }
}
