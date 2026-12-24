const path = require('path')
const { merge } = require('webpack-merge')
const webpack = require('webpack')

const baseConfig = require('./webpack.config.base')
const { createFilesystemCache } = require('../utils')


module.exports = merge(baseConfig, {
  mode: 'development',
  cache: createFilesystemCache('main', 'development', [
    __filename,
    path.join(__dirname, 'webpack.config.base.js'),
    ...(process.platform == 'darwin' ? [path.join(__dirname, 'macTitlebar.js')] : []),
  ]),
  entry: {
    main: path.join(__dirname, '../../src/main/index-dev.ts'),
    // 'dbService.worker': path.join(__dirname, '../../src/main/worker/dbService/index.ts'),
  },
  devtool: 'eval-source-map',
  plugins: [
    new webpack.DefinePlugin({
      'process.env': {
        NODE_ENV: '"development"',
      },
      webpackStaticPath: `"${path.join(__dirname, '../../src/static').replace(/\\/g, '\\\\')}"`,
      webpackUserApiPath: `"${path.join(__dirname, '../../src/main/modules/userApi').replace(/\\/g, '\\\\')}"`,
    }),
  ],
  performance: {
    maxEntrypointSize: 1024 * 1024 * 50,
    maxAssetSize: 1024 * 1024 * 30,
  },
})
