import { Pool } from 'pg';
import { config } from '../shared/config';
import { createApp } from './app';

const db = new Pool({ connectionString: config.consoleDb });
createApp(db).listen(config.consolePort, () => console.log(`console API listening on ${config.consolePort}`));
