const mongoose = require('mongoose');

const userSettingsSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      index: true,
      sparse: true,
    },
    workspaceId: {
      type: String,
      required: true,
      unique: true,
      default: 'default',
    },
    seekInterval: {
      type: Number,
      default: 15,
      min: 1,
      max: 600,
    },
    playbackSpeed: {
      type: Number,
      default: 1.25,
    },
    doubleTapToSkip: {
      type: Boolean,
      default: false,
    },
    autoPlayNext: {
      type: Boolean,
      default: true,
    },
    doubleTapWindow: {
      type: Number,
      default: 450,
      min: 200,
      max: 1200,
    },
    audioOnlyMode: {
      type: Boolean,
      default: false,
    },
    wakeLockPreferred: {
      type: Boolean,
      default: true,
    },
    activeMode: {
      type: String,
      enum: ['study', 'car', 'theater'],
      default: 'study',
    },
    activeVideoId: {
      type: String,
      default: null,
    },
    sidecarUrl: {
      type: String,
      default: '',
    },
    sidecarApiKey: {
      type: String,
      default: '',
    },
    fallbackConverterUrl: {
      type: String,
      default: 'https://ytmp3.gl/',
    },
    offlineStorageCapMB: {
      type: Number,
      default: 2048,
      min: 256,
      max: 51200,
    },
    autoCleanupWatched: {
      type: Boolean,
      default: false,
    },
    playlists: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model('UserSettings', userSettingsSchema);
