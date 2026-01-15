require('dotenv').config();
const express = require('express');
const http = require('http');
const mongoose = require('mongoose');
const cors = require('cors');
const socketIo = require('socket.io');
const multer = require('multer'); // NEW
const xlsx = require('xlsx');     // NEW
const Quiz = require('./models/Quiz'); 
const GameSession = require('./models/GameSession');

const socketHandler = require('./socket/socketHandler');

const app = express();
const server = http.createServer(app);
const io = socketIo(server, {
  cors: { origin: "*", methods: ["GET", "POST"] }
});

// Middleware
app.use(cors({
  origin: "*",
  methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"]
}));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static('public'));

// Configure Multer (Memory Storage for immediate parsing)
const upload = multer({ 
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 } // 50MB limit
});

// Database Connection
mongoose.connect(process.env.MONGO_URI)
  .then(() => console.log('MongoDB Connected'))
  .catch(err => console.log(err));


// 1. Get List of All Past Quizzes
app.get('/api/history', async (req, res) => {
  try {
    // Return basic info only - find completed sessions (isLive = false)
    const history = await GameSession.find({ isLive: false })
      .select('_id quizName startTime endTime teams')
      .sort({ startTime: -1 });
    
    console.log(`Found ${history.length} completed sessions (isLive = false)`);
    
    // Also log all sessions for debugging
    const allSessions = await GameSession.find({})
      .select('_id quizName isLive startTime')
      .sort({ startTime: -1 });
    console.log(`Total sessions in DB: ${allSessions.length}`);
    allSessions.forEach(s => console.log(`  - ${s.quizName || 'UNDEFINED'} (isLive: ${s.isLive})`));
    
    // Filter out any with undefined quizName for the response
    const validHistory = history.map(h => ({
      ...h.toObject(),
      quizName: h.quizName || `Quiz - ${new Date(h.startTime).toLocaleString()}`
    }));
    
    res.json(validHistory);
  } catch (err) { 
    console.error('History fetch error:', err);
    res.status(500).json({ error: err.message }); 
  }
});

app.get('/api/history/:id', async (req, res) => {
  try {
    console.log(`Fetching history for ID: ${req.params.id}`);
    const session = await GameSession.findById(req.params.id).populate('quizId');
    if (!session) {
      console.log(`Session not found for ID: ${req.params.id}`);
      return res.status(404).json({ error: "Session not found" });
    }
    
    // Ensure quizName has a fallback
    if (!session.quizName) {
      session.quizName = `Quiz - ${new Date(session.startTime).toLocaleString()}`;
    }
    
    res.json(session);
  } catch (err) { 
    console.error('Detailed history fetch error:', err);
    res.status(500).json({ error: err.message }); 
  }
});

// 3. Export Quiz Session to Excel
app.get('/api/history/:id/export', async (req, res) => {
  try {
    const session = await GameSession.findById(req.params.id).populate('quizId');
    if (!session) {
      return res.status(404).json({ error: "Session not found" });
    }

    // Prepare data for Excel
    const workbook = xlsx.utils.book_new();
    
    // Sheet 1: Quiz Details
    const detailsData = [
      { Field: 'Quiz Name', Value: session.quizName || 'N/A' },
      { Field: 'Date', Value: new Date(session.startTime).toLocaleString() },
      { Field: 'End Time', Value: session.endTime ? new Date(session.endTime).toLocaleString() : 'N/A' },
      { Field: 'Total Teams', Value: session.teams.length }
    ];
    const detailsSheet = xlsx.utils.json_to_sheet(detailsData);
    xlsx.utils.book_append_sheet(workbook, detailsSheet, "Quiz Details");
    
    // Sheet 2: Team Scores
    const teamScores = session.teams.map(team => ({
      'Team Name': team.name,
      'Score': team.score
    }));
    const scoresSheet = xlsx.utils.json_to_sheet(teamScores);
    xlsx.utils.book_append_sheet(workbook, scoresSheet, "Team Scores");
    
    // Sheet 3: Answer Log
    const answerLog = (session.logs || []).map(log => ({
      'Question': log.questionText,
      'Team': log.teamName,
      'Answer': log.answerGivenIndex + 1,
      'Correct': log.isCorrect ? 'Yes' : 'No',
      'Time (seconds)': log.timeTakenSeconds ? log.timeTakenSeconds.toFixed(2) : 'N/A'
    }));
    const logSheet = xlsx.utils.json_to_sheet(answerLog);
    xlsx.utils.book_append_sheet(workbook, logSheet, "Answer Log");

    // Send as download
    const fileName = `${session.quizName || 'Quiz'}_${new Date().getTime()}.xlsx`;
    res.setHeader('Content-Disposition', `attachment; filename=${fileName}`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    
    const buffer = xlsx.write(workbook, { bookType: 'xlsx', type: 'buffer' });
    res.send(buffer);
  } catch (err) {
    console.error('Export error:', err);
    res.status(500).json({ error: err.message });
  }
});

// 3. Debug endpoint: Get all sessions (both live and completed)
app.get('/api/debug/all-sessions', async (req, res) => {
  try {
    const allSessions = await GameSession.find({})
      .select('_id quizName isLive startTime endTime teams')
      .sort({ startTime: -1 });
    
    res.json({
      total: allSessions.length,
      sessions: allSessions
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- NEW API ROUTE: Upload Excel ---
app.post('/api/upload-quiz', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      console.log("No file received in request");
      return res.status(400).json({ error: "No file uploaded", success: false });
    }

    console.log("File received:", req.file.originalname);

    // 1. Parse Excel from Buffer
    const workbook = xlsx.read(req.file.buffer, { type: 'buffer' });
    const sheetName = workbook.SheetNames[0];
    const sheet = workbook.Sheets[sheetName];
    const data = xlsx.utils.sheet_to_json(sheet);

    if (!data || data.length === 0) {
      return res.status(400).json({ error: "Excel file is empty", success: false });
    }

    // 2. Transform Data to Mongoose Schema Format
    const formattedQuestions = data.map(row => {
      return {
        text: row.Question || row.question || "",
        options: [row.OptionA || row.optionA || "", row.OptionB || row.optionB || "", row.OptionC || row.optionC || "", row.OptionD || row.optionD || ""],
        // Excel uses 1-4, Array uses 0-3. Subtract 1.
        correctIndex: (row.CorrectAnswer || row.correctAnswer || 1) - 1, 
        timeLimit: 30
      };
    });

    // 3. Save to DB
    const newQuiz = await Quiz.create({
      title: req.body.title || "Uploaded Quiz",
      questions: formattedQuestions
    });

    console.log(`Quiz Uploaded: ${newQuiz._id} with ${formattedQuestions.length} questions`);

    // 4. Return ID to Frontend
    res.json({ success: true, quizId: newQuiz._id, count: formattedQuestions.length });

  } catch (err) {
    console.error("Upload error:", err);
    res.status(500).json({ error: "Failed to process excel file", success: false, details: err.message });
  }
});

// --- NEW API ROUTE: Export History to Excel ---
// --- NEW API ROUTE: Export History to Excel ---
app.get('/api/history/:id/export', async (req, res) => {
  try {
    const session = await GameSession.findById(req.params.id);
    if (!session) return res.status(404).send("Session not found");

    // 1. SAFETY CHECKS (Handle old data)
    const safeName = session.quizName || "Untitled_Quiz"; // Fallback if name is missing
    const safeDate = session.startTime ? new Date(session.startTime).toLocaleString() : "Unknown Date";
    const totalQuestions = session.logs ? session.logs.length : 0;

    // --- SHEET 1: SUMMARY & SCORES ---
    const summaryData = [
      ["Quiz Name", safeName],
      ["Date", safeDate],
      ["Total Questions", totalQuestions], 
      [], // Empty row
      ["Team Name", "Final Score"] // Header
    ];

    if (session.teams) {
      session.teams.forEach(t => {
        summaryData.push([t.name || "Unknown Team", t.score || 0]);
      });
    }

    // --- SHEET 2: DETAILED LOGS ---
    const logData = [
      ["Time", "Question", "Team", "Answer Index", "Result", "Time Taken (s)"] // Header
    ];

    if (session.logs && Array.isArray(session.logs)) {
      session.logs.forEach(log => {
        // Safety for individual log fields
        const logTime = log.timestamp ? new Date(log.timestamp).toLocaleTimeString() : "-";
        const timeTaken = log.timeTakenSeconds ? log.timeTakenSeconds.toFixed(2) : "N/A";
        
        logData.push([
          logTime,
          log.questionText || "Unknown Question",
          log.teamName || "Unknown Team",
          log.answerGivenIndex,
          log.isCorrect ? "Correct" : "Wrong",
          timeTaken
        ]);
      });
    }

    // --- BUILD WORKBOOK ---
    const wb = xlsx.utils.book_new();
    const wsSummary = xlsx.utils.aoa_to_sheet(summaryData);
    const wsLogs = xlsx.utils.aoa_to_sheet(logData);

    xlsx.utils.book_append_sheet(wb, wsSummary, "Scoreboard");
    xlsx.utils.book_append_sheet(wb, wsLogs, "Detailed Logs");

    // --- SEND FILE ---
    // Sanitize filename to remove special characters
    const safeFileName = safeName.replace(/[^a-zA-Z0-9]/g, "_");
    const fileName = `Quiz_Report_${safeFileName}.xlsx`;
    
    const buffer = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });

    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buffer);

  } catch (err) {
    console.error("Export Error:", err);
    res.status(500).send(`Error generating Excel: ${err.message}`);
  }
});

// Init Socket Handler
socketHandler(io);

const PORT = process.env.PORT || 5000;
server.listen(PORT, () => console.log(`Server running on port ${PORT}`));