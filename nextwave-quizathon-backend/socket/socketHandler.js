const GameSession = require('../models/GameSession');
const Quiz = require('../models/Quiz');

module.exports = (io) => {
  const generateRoomCode = () => Math.floor(100000 + Math.random() * 900000).toString();

  io.on('connection', (socket) => {
    console.log(`User connected: ${socket.id}`);

    // --- 1. ADMIN: Create Room ---
    socket.on('create_room', async ({ quizId, quizName, mode }) => {
      try {
        const roomCode = generateRoomCode();
        
        // Default to round-robin if not specified
        const selectedMode = mode || 'round-robin'; 

        // Resolve Quiz ID and Get Questions
        let finalQuizId = quizId;
        let sessionQuestions = [];

        if (!finalQuizId) {
          // Scenario A: Create Demo Quiz
          const demoQuiz = await Quiz.create({
            title: "Demo Quiz",
            questions: [
              { text: "What is 2 + 2?", options: ["3", "4", "5", "6"], correctIndex: 1 },
              { text: "Capital of India?", options: ["Mumbai", "Delhi", "Chennai", "Kolkata"], correctIndex: 1 },
              { text: "Language of Web?", options: ["Java", "Python", "JavaScript", "C#"], correctIndex: 2 }
            ]
          });
          finalQuizId = demoQuiz._id;
          sessionQuestions = [...demoQuiz.questions];
        } else {
          // Scenario B: Fetch Existing Quiz
          const existingQuiz = await Quiz.findById(finalQuizId);
          if (existingQuiz) {
            sessionQuestions = [...existingQuiz.questions];
          }
        }

        // ALWAYS SHUFFLE for 'student-paced' (formerly rapid-fire)
        if (selectedMode === 'student-paced' || selectedMode === 'rapid-fire') {
            for (let i = sessionQuestions.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1));
                [sessionQuestions[i], sessionQuestions[j]] = [sessionQuestions[j], sessionQuestions[i]];
            }
        }

        const finalName = quizName && quizName.trim() ? quizName.trim() : `Quiz Session - ${new Date().toLocaleString()}`;

        const session = new GameSession({
          roomCode,
          hostSocketId: socket.id,
          quizId: finalQuizId,
          quizName: finalName,
          teams: [],
          mode: selectedMode,
          shuffledQuestions: sessionQuestions
        });

        await session.save();
        socket.join(roomCode);
        
        socket.emit('room_created', { 
            roomCode, 
            quizId: finalQuizId,
            mode: selectedMode 
        });
        
        console.log(`Room ${roomCode} created. Mode: ${selectedMode}`);

      } catch (err) { 
        console.error('Error creating room:', err); 
      }
    });

    // --- 2. DASHBOARD ---
    socket.on('join_dashboard', (roomCode) => {
      socket.join(roomCode);
      console.log(`Dashboard joined room ${roomCode}`);
    });

    // --- 3. TEAM JOIN (Updated for Student Paced Tracking) ---
    socket.on('join_team', async ({ roomCode, teamName }) => {
      const session = await GameSession.findOne({ roomCode });
      if (session) {
        // Add team with new student-paced fields
        session.teams.push({ 
            name: teamName, 
            socketId: socket.id, 
            score: 0,
            currentQuestionIndex: 0, 
            skippedQuestionIndices: [],
            isFinished: false
        });
        
        await session.save();
        socket.join(roomCode);
        
        // Notify Dashboard
        io.to(roomCode).emit('update_dashboard', { 
          teams: session.teams, 
          message: `Team ${teamName} joined!`,
          mode: session.mode
        });
        
        socket.emit('joined_success', { teamName, mode: session.mode });
      } else {
        socket.emit('error', 'Room not found');
      }
    });

    // =========================================================
    //  NEW LOGIC: STUDENT PACED MODE (Async / Rapid Fire)
    // =========================================================

    // A. Admin starts the test
    socket.on('start_student_paced_test', async (roomCode) => {
        const session = await GameSession.findOne({ roomCode });
        if(!session) return;
        
        // Notify all teams the test has started
        io.to(roomCode).emit('test_started', { totalQuestions: session.shuffledQuestions.length });
    });

    // B. Student asks for their specific next question
// B. Student asks for their specific next question
    socket.on('request_next_question', async ({ roomCode }) => {
        const session = await GameSession.findOne({ roomCode });
        if(!session) return;

        const team = session.teams.find(t => t.socketId === socket.id);
        if(!team) return;

        if (team.isFinished) {
            socket.emit('test_completed', { score: team.score });
            return;
        }

        let questionToSend = null;
        let isRevisitingSkipped = false;
        let qIndexForClient = -1;

        // Priority 1: New Questions
        if (team.currentQuestionIndex < session.shuffledQuestions.length) {
            questionToSend = session.shuffledQuestions[team.currentQuestionIndex];
            qIndexForClient = team.currentQuestionIndex;
        } 
        // Priority 2: Skipped Questions
        else if (team.skippedQuestionIndices.length > 0) {
            const skippedIndex = team.skippedQuestionIndices[0]; 
            questionToSend = session.shuffledQuestions[skippedIndex];
            isRevisitingSkipped = true;
            qIndexForClient = skippedIndex;
        } 
        // Priority 3: Finish (No questions left)
        else {
            // 1. Mark this specific team as finished
            team.isFinished = true;
            
            // 2. Save the session first to update this team's status
            await session.save();

            // 3. Notify this student
            socket.emit('test_completed', { score: team.score });
            io.to(roomCode).emit('update_dashboard', { teams: session.teams, mode: 'student-paced' });

            // --- NEW: CHECK IF ALL STUDENTS ARE FINISHED ---
            // We fetch the session again or check the in-memory array to be safe, 
            // but session.teams is already updated in memory above.
            const allFinished = session.teams.every(t => t.isFinished);

            if (allFinished) {
                console.log(`Auto-ending session ${roomCode}: All students finished.`);
                session.isLive = false;
                session.endTime = new Date();
                await session.save();

                // Trigger Game Over Screen on Dashboard/Admin
                io.to(roomCode).emit('game_over', session.teams);
            }
            // -----------------------------------------------
            
            return;
        }

        // Send the question found in Priority 1 or 2
        socket.emit('receive_personal_question', {
            question: questionToSend.text,
            options: questionToSend.options,
            qIndex: qIndexForClient,
            total: session.shuffledQuestions.length,
            isSkippedReview: isRevisitingSkipped,
            remainingSkips: team.skippedQuestionIndices.length
        });
    });

    // C. Student Submits (Answer or Skip)
    socket.on('submit_student_answer', async ({ roomCode, answerIndex, isSkipped }) => {
        const session = await GameSession.findOne({ roomCode });
        if(!session) return;

        const teamIndex = session.teams.findIndex(t => t.socketId === socket.id);
        if(teamIndex === -1) return;
        const team = session.teams[teamIndex];

        // --- SKIP LOGIC ---
        if (isSkipped) {
            if (team.currentQuestionIndex < session.shuffledQuestions.length) {
                // Normal flow: Add to skip list, move to next
                session.teams[teamIndex].skippedQuestionIndices.push(team.currentQuestionIndex);
                session.teams[teamIndex].currentQuestionIndex += 1;
            } else {
                // Revisiting flow: Rotate to end of list
                const currentSkippedID = session.teams[teamIndex].skippedQuestionIndices.shift();
                session.teams[teamIndex].skippedQuestionIndices.push(currentSkippedID);
            }
            await session.save();
            socket.emit('answer_ack', { status: 'skipped' });
            return;
        }

        // --- ANSWER LOGIC ---
        let actualQuestionIndex = -1;
        if (team.currentQuestionIndex < session.shuffledQuestions.length) {
            actualQuestionIndex = team.currentQuestionIndex;
        } else if (team.skippedQuestionIndices.length > 0) {
            actualQuestionIndex = team.skippedQuestionIndices[0];
        }

        const question = session.shuffledQuestions[actualQuestionIndex];
        
        let isCorrect = false;
        if (answerIndex === question.correctIndex) {
            session.teams[teamIndex].score += 10;
            isCorrect = true;
        }

        // Log the attempt
        session.logs.push({
            questionText: question.text,
            teamName: team.name,
            answerGivenIndex: answerIndex,
            isCorrect: isCorrect,
            timeTakenSeconds: 0 
        });

        // Advance Pointers
        if (team.currentQuestionIndex < session.shuffledQuestions.length) {
            session.teams[teamIndex].currentQuestionIndex += 1;
        } else {
            session.teams[teamIndex].skippedQuestionIndices.shift();
        }

        await session.save();
        io.to(roomCode).emit('update_dashboard', { teams: session.teams, mode: 'student-paced' });
        socket.emit('answer_ack', { status: 'saved' });
    });


    // =========================================================
    //  LEGACY LOGIC: ROUND ROBIN MODE ONLY
    // =========================================================

    // --- ADMIN: Next Question (Round Robin Only) ---
    socket.on('next_question', async (roomCode) => {
      const session = await GameSession.findOne({ roomCode });
      if (!session) return;

      // BLOCK if mode is student-paced
      if (session.mode === 'student-paced') return; 

      session.currentQuestionIndex += 1;

      // Check Game Over
      if (session.currentQuestionIndex >= session.shuffledQuestions.length) {
        session.isLive = false;
        session.endTime = new Date();
        await session.save();
        io.to(roomCode).emit('game_over', session.teams);
        return;
      }

      session.currentQuestionStartTime = new Date();
      const isLastQuestion = (session.currentQuestionIndex === session.shuffledQuestions.length - 1);
      const currentQuestion = session.shuffledQuestions[session.currentQuestionIndex];
      
      await session.save(); 

      // Round Robin Logic
      if (session.mode === 'round-robin') {
          const activeTeamIndex = session.currentTurnIndex % session.teams.length;
          const activeTeam = session.teams[activeTeamIndex];

          io.to(activeTeam.socketId).emit('receive_question', {
            question: currentQuestion.text,
            options: currentQuestion.options,
            isLastQuestion
          });
          
          session.teams.forEach((team, idx) => {
            if(idx !== activeTeamIndex) {
                io.to(team.socketId).emit('wait_turn', { 
                    message: `Waiting for ${activeTeam.name}` 
                });
            }
          });

          io.to(roomCode).emit('update_dashboard', {
            teams: session.teams,
            currentQuestion: currentQuestion.text,
            activeTeam: activeTeam.name,
            isLastQuestion,
            mode: 'round-robin'
          });
      }
    });

    // --- TEAM: Submit Answer (Round Robin Only) ---
    socket.on('submit_answer', async ({ roomCode, answerIndex }) => {
      const session = await GameSession.findOne({ roomCode });
      if (!session) return;

      // BLOCK if mode is student-paced (they use submit_student_answer)
      if (session.mode === 'student-paced') return;

      const teamIndex = session.teams.findIndex(t => t.socketId === socket.id);
      if (teamIndex === -1) return;
      const team = session.teams[teamIndex];
      const question = session.shuffledQuestions[session.currentQuestionIndex];

      // Time Limit Check
      const now = new Date();
      const timeTaken = (now - new Date(session.currentQuestionStartTime)) / 1000;
      if (timeTaken > 30) {
         socket.emit('answer_result', { isCorrect: false, points: 0, message: "Time Up!" });
         return;
      }

      // Turn Check
      if (session.mode === 'round-robin') {
          const activeTeamIndex = session.currentTurnIndex % session.teams.length;
          if (teamIndex !== activeTeamIndex) return; 
      }

      // Scoring
      let points = 0;
      let isCorrect = false;
      if (answerIndex === question.correctIndex) {
        points = 10;
        session.teams[teamIndex].score += points;
        isCorrect = true;
      }

      // Logging
      session.logs.push({
        questionText: question.text,
        teamName: team.name,
        answerGivenIndex: answerIndex,
        isCorrect: isCorrect,
        timeTakenSeconds: timeTaken
      });

      // Save & Reveal
      session.currentTurnIndex += 1;
      await session.save();

      io.to(roomCode).emit('reveal_answer', {
        correctIndex: question.correctIndex,
        winner: isCorrect ? team.name : "No one",
        updatedTeams: session.teams
      });
      
      socket.emit('answer_result', { isCorrect, points });
    });

    socket.on('disconnect', () => {
      console.log('User disconnected');
    });
  });
};