const express = require('express');
const router = express.Router();

const {
  getDirectMessages,
  getBroadcasts,
  sendMessage
} = require('../controllers/messageController');

const { protect } = require('../middleware/authMiddleware');

const Message = require('../models/Message');

router.route('/')
  .post(protect, sendMessage);

router.route('/direct/:userId')
  .get(protect, getDirectMessages);

router.route('/broadcast/:zone')
  .get(protect, getBroadcasts);

// HISTORY ROUTE
router.get('/history/:chatId', async (req, res) => {

  try {

    const messages = await Message
      .find({
        chatId: req.params.chatId
      })
      .sort({ createdAt: 1 })
      .limit(100);

    res.json(messages);

  } catch(err) {

    res.status(500).json({
      error: err.message
    });

  }

});

module.exports = router;