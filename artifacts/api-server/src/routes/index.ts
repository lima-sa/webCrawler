import { Router, type IRouter } from "express";
import healthRouter from "./health";
import crawlerRouter from "./crawler";

const router: IRouter = Router();

router.use(healthRouter);
router.use(crawlerRouter);

export default router;
