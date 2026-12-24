const path = require('path')
const webpack = require('webpack')

const { merge } = require('webpack-merge')

const baseConfig = require('./webpack.config.base')
const { createFilesystemCache } = require('../utils')

const gitInfo = {
  commit_id: '',
  commit_date: '',
}

module.exports = merge(baseConfig, {
  mode: 'development',
  cache: createFilesystemCache('renderer', 'development', [
    __filename,
    path.join(__dirname, 'webpack.config.base.js'),
    path.join(__dirname, '../vue-loader.config.js'),
    path.join(__dirname, '../css-loader.config.js'),
  ]),
  devtool: 'eval-source-map',
  plugins: [
    new webpack.DefinePlugin({
      'process.env': {
        NODE_ENV: '"development"',
        ELECTRON_DISABLE_SECURITY_WARNINGS: 'true',
      },
      // ENVIRONMENT: 'process.env',
      __VUE_OPTIONS_API__: 'true',
      __VUE_PROD_DEVTOOLS__: 'false',
      __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
      COMMIT_ID: `"${gitInfo.commit_id}"`,
      COMMIT_DATE: `"${gitInfo.commit_date}"`,
      staticPath: `"${path.join(__dirname, '../../src/static').replace(/\\/g, '\\\\')}"`,
    }),
  ],
  performance: {
    hints: false,
  },
})

