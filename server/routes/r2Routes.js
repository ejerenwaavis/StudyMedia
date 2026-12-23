const express = require('express');
const router = express.Router();
const r2Controller = require('../controllers/r2Controller');
const { requireAuth } = require('../middleware/requireAuth');

// Public non-sensitive R2 configuration diagnostic endpoint
router.get('/status', r2Controller.getStatus);

// All object presign & delete endpoints strictly require JWT auth
router.use(requireAuth);

router.post('/upload-url', r2Controller.getUploadUrl);
router.get('/stream-url', r2Controller.getStreamUrl);
router.delete('/object', r2Controller.deleteObject);

module.exports = router;
