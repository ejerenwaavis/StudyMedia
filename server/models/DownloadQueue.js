const mongoose = require('mongoose');

const downloadQueueItemSchema = new mongoose.Schema(
  {
    videoId: {
      type: String,
      required: true,
      trim: true,
    },
    url: {
      type: String,
      default: '',
      trim: true,
    },
    title: {
      type: String,
      default: '',
      trim: true,
    },
    thumbnail: {
      type: String,
      default: null,
    },
    duration: {
      type: Number,
      default: 0,
    },
    playlistId: {
      type: String,
      default: 'default',
      trim: true,
    },
    format: {
      type: String,
      enum: ['mp4', 'mp3'],
      default: 'mp4',
    },
    quality: {
      type: String,
      enum: ['max', '1080p', '720p'],
      default: 'max',
    },
    status: {
      type: String,
      enum: ['queued', 'paused', 'error', 'done'],
      default: 'queued',
    },
    error: {
      type: String,
      default: null,
    },
    addedAt: {
      type: Number,
      default: Date.now,
    },
    order: {
      type: Number,
      default: 0,
    },
  },
  { _id: false }
);

const downloadQueueSchema = new mongoose.Schema({
  userId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    unique: true,
    index: true,
  },
  items: {
    type: [downloadQueueItemSchema],
    default: [],
  },
  updatedAt: {
    type: Number,
    default: Date.now,
  },
});

module.exports = mongoose.model('DownloadQueue', downloadQueueSchema);
