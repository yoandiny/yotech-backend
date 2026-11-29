import express from 'express';
import cors from 'cors';
import morgan from 'morgan';
import dotenv from 'dotenv';
import apiRouter from './src/routes/index.js';
import { initDb } from './src/db/init.js';

dotenv.config();

const app = express();
const port = process.env.PORT || 3001;

app.use(cors());
app.use(morgan('dev'));
app.use(express.json({ limit: '25mb' }));

app.use('/api', apiRouter);

app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date() });
});

initDb().then(() => {
  app.listen(port, () => {
    console.log(`YoTech Backend running on http://localhost:${port}`);
  });
});
