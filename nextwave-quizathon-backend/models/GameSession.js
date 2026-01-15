const mongoose = require('mongoose');

const TeamSchema = new mongoose.Schema({
  name: String,
  socketId: String,
  score: { type: Number, default: 0 },
  // Student Paced Tracking
  currentQuestionIndex: { type: Number, default: 0 }, 
  skippedQuestionIndices: [Number], 
  isFinished: { type: Boolean, default: false }
});

const AnswerLogSchema = new mongoose.Schema({
  questionText: String,
  teamName: String,
  answerGivenIndex: Number, 
  isCorrect: Boolean,
  timeTakenSeconds: Number,
  timestamp: { type: Date, default: Date.now }
});

const GameSessionSchema = new mongoose.Schema({
  roomCode: String,
  hostSocketId: String,
  quizName: String,
  quizId: { type: mongoose.Schema.Types.ObjectId, ref: 'Quiz' },
  
  // --- FIX IS HERE: Added 'student-paced' to the enum ---
  mode: { 
    type: String, 
    enum: ['round-robin', 'rapid-fire', 'student-paced'], 
    default: 'round-robin' 
  },
  
  shuffledQuestions: [], 

  teams: [TeamSchema],
  
  currentTurnIndex: { type: Number, default: 0 },
  currentQuestionIndex: { type: Number, default: -1 }, 
  isLive: { type: Boolean, default: true },
  startTime: { type: Date, default: Date.now },
  endTime: Date,
  logs: [AnswerLogSchema]
});

module.exports = mongoose.model('GameSession', GameSessionSchema);