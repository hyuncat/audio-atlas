import {LocalLibrary} from './scripts/local/server.mjs';

export default {
  plugins: [LocalLibrary.plugin()],
  preview: {host: 'localhost', port: 4321},
};
