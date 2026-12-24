const path = require('path')
const webpack = require('webpack')

const { merge } = require('webpack-merge')

const baseConfig = require('./webpack.config.base')
const { createFilesystemCache } = require('../utils')

module.exports = merge(baseConfig, {
  mode: 'development',
  cache: createFilesystemCache('renderer-scripts', 'development', [
    __filename,
    path.join(__dirname, 'webpack.config.base.js'),
  ]),
  devtool: 'eval-source-map',
  plugins: [
    new webpack.DefinePlugin({
      'process.env': {
        NODE_ENV: '"development"',
        ELECTRON_DISABLE_SECURITY_WARNINGS: 'true',
      },
      staticPath: `"${path.join(__dirname, '../../src/static').replace(/\\/g, '\\\\')}"`,
    }),
  ],
  performance: {
    hints: false,
  },
})

