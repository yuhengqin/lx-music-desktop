const path = require('path')
const ESLintPlugin = require('eslint-webpack-plugin')
const { needleUrlPlugin } = require('../utils')

module.exports = {
  target: 'electron-renderer',
  entry: {
    'lyric-preload': path.join(__dirname, '../../src/main/modules/winLyric/preload.ts'),
    'user-api-preload': path.join(__dirname, '../../src/main/modules/userApi/renderer/preload.js'),
  },
  output: {
    filename: '[name].js',
    path: path.join(__dirname, '../../dist'),
    publicPath: '',
  },
  resolve: {
    alias: {
      '@root': path.join(__dirname, '../../src'),
      '@main': path.join(__dirname, '../../src/main'),
      '@renderer': path.join(__dirname, '../../src/renderer'),
      '@lyric': path.join(__dirname, '../../src/renderer-lyric'),
      '@static': path.join(__dirname, '../../src/static'),
      '@common': path.join(__dirname, '../../src/common'),
    },
    extensions: ['.tsx', '.ts', '.js', '.json', '.node'],
  },
  module: {
    rules: [
      {
        test: /\.tsx?$/,
        exclude: /node_modules/,
        use: {
          loader: 'ts-loader',
          options: {
            appendTsSuffixTo: [/\.vue$/],
          },
        },
      },
      {
        test: /\.node$/,
        use: 'node-loader',
      },
    ],
  },
  plugins: [
    needleUrlPlugin,
    new ESLintPlugin({
      extensions: ['js'],
      formatter: require('eslint-formatter-friendly'),
    }),
  ],
}
