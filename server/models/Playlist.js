const mongoose = require('mongoose');

const dubTrackSchema = new mongoose.Schema(
  {
    id: { type: String, required: true },
    lang: { type: String, required: true },
    label: { type: String, default: '' },
    voice: { type: String, default: '' },
    r2Key: { type: String, default: null },
    sizeBytes: { type: Number, default: 0 },
    createdAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const playlistItemSchema = new mongoose.Schema(
  {
    id: { type: String, required: true },
    videoId: { type: String },
    sourceType: {
      type: String,
      enum: ['youtube', 'vimeo', 'direct', 'local', 'r2'],
      default: 'youtube',
    },
    sourceUrl: { type: String, default: null },
    r2Key: { type: String, default: null },
    playlistId: { type: String, default: null },
    playlistTitle: { type: String, default: null },
    title: { type: String, default: 'Untitled Lecture' },
    author: { type: String, default: '' },
    thumbnail: { type: String, default: null },
    duration: { type: Number, default: 0 },
    lastPosition: { type: Number, default: 0 },
    mimeType: { type: String, default: null },
    sizeBytes: { type: Number, default: null },
    resolution: { type: String, default: null },
    queueOrder: { type: Number, default: 0 },
    lastWatchedAt: { type: String, default: null },
    publishedAt: { type: String, default: null },
    addedAt: { type: Number, default: () => Date.now() },
    updatedAt: { type: Number, default: () => Date.now() },
    pinnedOffline: { type: Boolean, default: false },
    completedAt: { type: Number, default: null },
    dubs: { type: [dubTrackSchema], default: [] },
  },
  { _id: false }
);

const playlistSchema = new mongoose.Schema({
  userId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true,
  },
  playlistId: {
    type: String,
    required: true,
  },
  name: {
    type: String,
    required: true,
    trim: true,
    default: 'Study Queue',
  },
  isSharedWithFriends: {
    type: Boolean,
    default: false,
    index: true,
  },
  sourcePlaylistUrl: {
    type: String,
    default: null,
  },
  sourcePlaylistId: {
    type: String,
    default: null,
  },
  lastSyncedAt: {
    type: Number,
    default: null,
  },
  autoSync: {
    type: Boolean,
    default: false,
  },
  autoDownloadNew: {
    type: Boolean,
    default: false,
  },
  autoDownloadFormat: {
    type: String,
    enum: ['mp3', 'mp4'],
    default: 'mp4',
  },
  sortBy: {
    type: String,
    enum: ['custom', 'newly_added', 'date_released', 'oldest_first', 'title_az'],
    default: 'custom',
  },
  items: {
    type: [playlistItemSchema],
    default: [],
  },
  createdAt: {
    type: Number,
    default: () => Date.now(),
  },
  updatedAt: {
    type: Number,
    default: () => Date.now(),
  },
});

playlistSchema.index({ userId: 1, playlistId: 1 }, { unique: true });

module.exports = mongoose.model('Playlist', playlistSchema);
