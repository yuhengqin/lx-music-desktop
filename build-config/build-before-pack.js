const { Arch } = require('electron-builder')
const { beforePack } = require('./deps')

module.exports = async({ electronPlatformName, arch }) => {
  beforePack(electronPlatformName, arch === Arch.armv7l ? 'arm' : Arch[arch])
}
