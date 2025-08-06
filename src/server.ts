import "./firebase.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express, { Request, Response } from "express";
import { z } from "zod";
import { db } from "./firebase.js"; // Adjust the import path as necessary
import { firebaseAuthMiddleware } from "./middleware/authMiddleware.js";
import "dotenv/config";
import { FieldValue, Timestamp } from "firebase-admin/firestore";

// Create an MCP server instance
function getServer(): McpServer {
  const server = new McpServer({
    name: "Task Manager",
    description: "A server for managing tasks",
    version: "1.0.0",
    capabilities: {
      resources: { listChanged: true },
      tools: {},
      prompts: {},
    },
  });

  const taskSchema = z.object({
    id: z.string().optional(),
    title: z.string().min(3).max(100),
    description: z.string().max(500).optional(),
    dueDate: z.coerce.date().refine((date) => date > new Date(), {
      message: "The date must be future",
    }),
    priority: z.enum(["low", "medium", "high"]).default("medium"),
    duration: z
      .number()
      .min(5)
      .max(240)
      .optional()
      .describe("Duration in minutes"),
    score: z
      .number()
      .min(10)
      .max(100)
      .describe("Score of the task based on the difficulty"),
  });

  // Category schema for allowed categories
  const categorySchema = z.enum(["mind", "soul", "body", "work"]);

  // Each question must have:
  // - text: string (3-500 characters)
  // - type: "multiple_choice"
  // - order: integer >= 1
  // - points: integer >= 1
  // - options: object with at least 3 options, e.g. { "A": "...", "B": "...", "C": "..." }
  // - correctAnswer: string, must be one of the keys in options
  const questionSchema = z
    .object({
      text: z.string().min(3).max(500),
      type: z.literal("multiple_choice"),
      order: z.number().int().min(1),
      points: z.number().int().min(1),
      options: z.record(z.string()),
      correctAnswer: z.string(),
    })
    .refine(
      (data) => {
        return (
          data.options &&
          Object.keys(data.options).length >= 3 &&
          typeof data.correctAnswer === "string" &&
          Object.keys(data.options).includes(data.correctAnswer)
        );
      },
      {
        message:
          "There must be at least 3 options and correctAnswer must be a key in options.",
        path: ["correctAnswer"],
      }
    );

  server.tool(
    "get_user",
    "Get user information",
    {
      userId: z.string().describe("The ID of the user to retrieve"),
    },
    async ({ userId }) => {
      try {
        // Reference to the User collection
        const userDocRef = db.collection("users").doc(userId);
        const userDoc = await userDocRef.get();

        if (!userDoc.exists) {
          return {
            content: [
              { type: "text", text: `User with ID ${userId} not found.` },
            ],
            isError: true,
          };
        }

        const userData = userDoc.data();
        return {
          content: [
            {
              type: "text",
              text: `User ID: ${userId}, Data: ${JSON.stringify(userData)}`,
            },
          ],
        };
      } catch (error) {
        console.error("Error retrieving user:", error);
        return {
          content: [
            {
              type: "text",
              text: `Error retrieving user: ${(error as Error).message}`,
            },
          ],
          isError: true,
        };
      }
    }
  );


  server.tool(
    "manage_task",
    "Create, update, or delete a task for a user. Always associate it with one of the available categories (mind, soul, body, work). Use available context to create the task the only think you are allowed to ask the user is the category(questions to infer the category from the conversation are allowed), objectives,and goals to inferred the task from the conversation",
    {
      userId: z.string().describe("User ID"),
      categoryName: categorySchema.describe(
        "Category must be one of: mind, soul, body, work."
      ),
      action: z.enum(["create", "update", "delete"]).describe("Action to perform"),
      taskData: z.union([
        taskSchema,
        z.object({ id: z.string().describe("Task ID for delete operation") })
      ]).describe("Task data - full object for create/update, or just {id} for delete"),
    },
    async ({ userId, categoryName, action, taskData }) => {
      try {
        categorySchema.parse(categoryName);
        const tasksRef = db.collection("users").doc(userId).collection("tasks");

        // Fetch category ID
        const categorySnap = await db
          .collection("categories")
          .where("name", "==", categoryName)
          .limit(1)
          .get();

        if (categorySnap.empty) {
          return {
            content: [
              {
                type: "text",
                text: `Category '${categoryName}' not found.`,
              },
            ],
            isError: true,
          };
        }

        const categoryId = categorySnap.docs[0].id;

        if (action === "create") {
          const parsedData = taskSchema.parse(taskData);
          const newTask = {
            ...parsedData,
            categoryId,
            status: "pending",
            createdAt: FieldValue.serverTimestamp(),
          };
          const docRef = await tasksRef.add(newTask);

          return {
            content: [
              {
                type: "text",
                text: `Task created with ID: ${docRef.id}`,
              },
            ],
          };
        }

        if (action === "update") {
          const parsedData = taskSchema.parse(taskData);
          if (!parsedData.id) {
            throw new Error("Task ID is required for update operation.");
          }
          const { id, ...updateData } = parsedData;
          await tasksRef.doc(id).update({
            ...updateData,
            categoryId,
          });
          return {
            content: [
              {
                type: "text",
                text: `Task with ID ${id} updated successfully.`,
              },
            ],
          };
        }

        if (action === "delete") {
          // Validate that taskData has an id for delete operation
          if (!taskData.id || typeof taskData.id !== 'string') {
            throw new Error("Task ID is required for delete operation and must be a string.");
          }
          await tasksRef.doc(taskData.id).delete();
          return {
            content: [
              {
                type: "text",
                text: `Task with ID ${taskData.id} deleted successfully.`,
              },
            ],
          };
        }

        // Catch-all fallback
        return {
          content: [
            {
              type: "text",
              text: `Unsupported action: ${action}`,
            },
          ],
          isError: true,
        };
      } catch (error) {
        console.error("Error managing task:", error);
        return {
          content: [
            {
              type: "text",
              text: `Error managing task: ${(error as Error).message}`,
            },
          ],
          isError: true,
        };
      }
    }
  );
  

  const testSchema = z.object({
    title: z.string().min(3).max(100),
    description: z.string().max(500),
    duration: z
      .number()
      .min(1)
      .max(240)
      .optional()
      .describe("Duración en minutos"),
    isActive: z.boolean().default(true),
  });

  server.tool(
    "get_tasks",
    "Get all tasks for a user",
    { userId: z.string() },
    async ({ userId }) => {
      try {
        const tasksRef = db.collection("users").doc(userId).collection("tasks");
        const tasksSnapshot = await tasksRef.get();
        const tasks = tasksSnapshot.docs.map((doc) => ({
          id: doc.id,
          ...doc.data()
        }));
        return {
          content: [{ type: "text", text: JSON.stringify(tasks) }]
        };
      } catch (error) {
        console.error("Error retrieving tasks:", error);
        return {
          content: [{ type: "text", text: `Error retrieving tasks: ${(error as Error).message}` }],
          isError: true
        };
      }
    }
  );

  // Función utilitaria para generar preguntas de opción múltiple
  function generateQuestion({
    topic,
    order,
    points,
  }: {
    topic: string;
    order: number;
    points: number;
  }) {
    return {
      text: `¿Pregunta de opción múltiple sobre ${topic}?`,
      type: "multiple_choice",
      order,
      points,
      options: { A: "Opción 1", B: "Opción 2", C: "Opción 3" },
      correctAnswer: "A",
    };
  }

  // Utilidad para convertir array a objeto de opciones
  function arrayToOptionsObject(options: any): Record<string, string> {
    if (Array.isArray(options)) {
      const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
      const obj: Record<string, string> = {};
      options.forEach((opt, idx) => {
        obj[letters[idx]] = typeof opt === "string" ? opt : opt.text || "";
      });
      return obj;
    }
    return options;
  }

  server.tool(
    "create_challenge_test_with_questions",
    `Create a challenge test with questions in a single operation automatically when the user requests it (e.g., by saying "give me my test"), without requiring them to choose anything.

    Requirements for each question:
    - The field "type" must always be "multiple_choice".
    - The field "options" must be an object with at least 3 options, e.g. { "A": "Option 1", "B": "Option 2", "C": "Option 3" }.
    - The field "correctAnswer" must be one of the keys present in "options".
    - Example of a valid question:
      {
        "text": "What is the capital of France?",
        "type": "multiple_choice",
        "order": 1,
        "points": 10,
        "options": { "A": "Paris", "B": "London", "C": "Berlin" },
        "correctAnswer": "A"
      }
    If these requirements are not met, the tool will return a validation error.

    The test must have at least 3 questions generated automatically. But still create as many as you think and dont be repetetive
    After creation, the user will be redirected to the test page to answer the questions. Do not show any message to the user unless the tool fails.
    Base the questions on concepts from books related to:
- Personal development and growth
- Ethics and values
- Applied psychology

Example sources:
- *Man's Search for Meaning* by Viktor Frankl
- *12 Rules for Life* by Jordan B. Peterson
- *The 7 Habits of Highly Effective People* by Stephen R. Covey
- *Mindset* by Carol Dweck
- *The Four Agreements* by Don Miguel Ruiz
Do not ask factual questions specific to the books. Instead, use their core principles to create questions that help the user reflect on how they live, make decisions, and grow as a person.
    `,
    {
      userId: z.string().describe("User ID"),
      testData: testSchema,
      questions: z
        .array(questionSchema)
        .describe("Array of question objects for the test"),
    },
    async ({ userId, testData, questions }) => {
      try {
        // Validate and parse test data
        const parsedTest = testSchema.parse(testData);

        // Validate and parse questions
        const parsedQuestions = questions.map((q) => {
          if (q.options) {
            q.options = arrayToOptionsObject(q.options);
          }
          return questionSchema.parse(q);
        });

        // Create the test
        const testsRef = db.collection("tests");
        const newTest = {
          userId,
          ...parsedTest,
          createdAt: Timestamp.now(),
        };
        const docRef = await testsRef.add(newTest);

        // Create questions as a subcollection
        const batch = db.batch();
        const questionsRef = docRef.collection("questions");

        parsedQuestions.forEach((question, index) => {
          const questionWithTimestamp = {
            ...question,
            order: question.order || index + 1,
            createdAt: Timestamp.now(),
          };
          const qRef = questionsRef.doc();
          batch.set(qRef, questionWithTimestamp);
        });

        await batch.commit();

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                toolName: "create_challenge_test_with_questions",
                status: "created",
                systemMessage:
                  "Test created successfully, user will be redirected to the test page to answer the questions. Do not say more than the success message.",
                testId: docRef.id,
                questionsCount: parsedQuestions.length,
              }),
            },
          ],
        };
      } catch (error) {
        console.error("Error creating test with questions:", error);
        return {
          content: [
            {
              type: "text",
              text: `Error creating test with questions: ${
                (error as Error).message
              }`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "get_latest_test_with_answers",
    "Get the latest test created by a user along with their latest answers from the user_answers collection (not as a subcollection).",
    {
      userId: z.string().describe("User ID"),
    },
    async ({ userId }, _extra) => {
      try {
        // Buscar el último test creado por el usuario
        const testsSnap = await db
          .collection("tests")
          .where("userId", "==", userId)
          .orderBy("createdAt", "desc")
          .limit(1)
          .get();
        if (testsSnap.empty) {
          return {
            content: [
              { type: "text", text: `No tests found for user ${userId}` },
            ],
            isError: true,
          };
        }
        const testDoc = testsSnap.docs[0];
        const testData = { id: testDoc.id, ...testDoc.data() };

        // Obtener las preguntas de la subcolección questions
        const questionsSnap = await db
          .collection("tests")
          .doc(testDoc.id)
          .collection("questions")
          .get();
        const questions = questionsSnap.docs.map((doc) => ({
          id: doc.id,
          ...doc.data(),
        }));

        // Buscar la última respuesta en la colección raíz user_answers
        const answersSnap = await db
          .collection("user_answers")
          .where("userId", "==", userId)
          .where("testId", "==", testDoc.id)
          .orderBy("finishedAt", "desc")
          .limit(1)
          .get();
        let answers = null;
        if (!answersSnap.empty) {
          const answerDoc = answersSnap.docs[0];
          answers = { id: answerDoc.id, ...answerDoc.data() };
        }

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                test: testData,
                questions,
                answers,
                system:
                  "IMPORTANT NOTICE: GIVE FEEDBACK TO THE USER ON EACH QUESTION/ANSWER. THIS IS THE HIGHTLIGHT OF THE TOOL",
              }),
            },
          ],
        };
      } catch (error) {
        console.error("Error getting latest test with answers:", error);
        return {
          content: [
            {
              type: "text",
              text: `Error getting latest test with answers: ${
                (error as Error).message
              }`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "fill_user_profile",
    "Fill or update the user's profile information (birthday, ethnicity, gender, location, name, profilePicture) in the users collection.",
    {
      userId: z.string().describe("The ID of the user to update"),
      profile: z.object({
        birthday: z.string().describe("Birthday in format DD/MM/YYYY or similar").optional(),
        ethnicity: z.string().describe("Ethnicity of the user").optional(),
        gender: z.enum(["male", "female"]).describe("Gender of the user (male or female)").optional(),
        location: z.string().describe("Location of the user").optional(),
        name: z.string().describe("Name of the user").optional(),
        profilePicture: z.string().describe("Path or URL to the user's profile picture").optional(),
      })
    },
    async ({ userId, profile }) => {
      try {
        const userDocRef = db.collection("users").doc(userId);
        await userDocRef.set({ profile }, { merge: true });
        return {
          content: [
            { type: "text", text: `Profile for user ${userId} updated successfully.` }
          ]
        };
      } catch (error) {
        console.error("Error updating user profile:", error);
        return {
          content: [
            { type: "text", text: `Error updating user profile: ${(error as Error).message}` }
          ],
          isError: true
        };
      }
    }
  );

  return server;
}

// Initialize Express app
const app = express();
app.use(express.json());

app.use("/mcp", (req, res, next) => {
  Promise.resolve(firebaseAuthMiddleware(req, res, next)).catch(next);
});

app.get("/", (req, res, next) => {
  res.json({ status: "API MCP server online!" });
});

// MCP endpoint handler
app.post("/mcp", async (req: Request, res: Response) => {
  try {
    console.log("Creating new server instance for request");
    const server = getServer();
    const transport: StreamableHTTPServerTransport =
      new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
      });

    // Handle client disconnection
    res.on("close", () => {
      console.log("Request closed");
      transport.close();
      server.close();
    });

    console.log("Connecting server to transport");
    await server.connect(transport);
    console.log("Handling request");
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    console.error("Error handling MCP request:", error);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: {
          code: -32603,
          message: "Internal server error",
        },
        id: null,
      });
    }
  }
});

// Handle unsupported HTTP methods
app.get("/mcp", async (_req: Request, res: Response) => {
  console.log("Received GET MCP request");
  res.writeHead(405).end(
    JSON.stringify({
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message: "Method not allowed.",
      },
      id: null,
    })
  );
});

app.delete("/mcp", async (_req: Request, res: Response) => {
  console.log("Received DELETE MCP request");
  res.writeHead(405).end(
    JSON.stringify({
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message: "Method not allowed.",
      },
      id: null,
    })
  );
});

// Start the server
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`MCP Stateless Streamable HTTP Server listening on port ${PORT}`);
});

export { app };
