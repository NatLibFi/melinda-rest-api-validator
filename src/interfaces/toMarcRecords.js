import httpStatus from 'http-status';
import {promisify, inspect} from 'util';
import {Json, MARCXML, AlephSequential, ISO2709} from '@natlibfi/marc-record-serializers';
import {createLogger} from '@natlibfi/melinda-backend-commons';
import {Error as ApiError, toAlephId} from '@natlibfi/melinda-commons';
import {MarcRecordError} from '@natlibfi/marc-record';
import {OPERATIONS, logError, QUEUE_ITEM_STATE, LOG_ITEM_TYPE, createRecordResponseItem, addRecordResponseItem} from '@natlibfi/melinda-rest-api-commons';
import {updateField001ToParamId, getIdFromRecord, getRecordMetadata, isValidAlephId} from '../utils.js';

export default function ({amqpOperator, mongoOperator, splitterOptions, mongoLogOperator}) {
  const {failBulkOnError, keepSplitterReport} = splitterOptions;
  const setTimeoutPromise = promisify(setTimeout);
  const logger = createLogger();
  //const mongoLogOperator = await mongoLogFactory(mongoUri);

  return {streamToRecords};

  // failBulkOnError env option is used as failOnError if failOnError is not given as a parameter
  // failOnError fails bulk for a single recordTransformation error
  async function streamToRecords({correlationId, headers, contentType, stream, failOnError = failBulkOnError, validateRecords = false, noop = false}) {
    logger.verbose(`Starting to transform stream to records`);
    logger.debug(`ValidateRecords: ${validateRecords}, failOnError: ${failOnError}, noop: ${noop}`);
    logger.debug(`Headers: ${JSON.stringify(headers)}`);
    logger.debug(`ContentType: ${JSON.stringify(contentType)}`);
    // recordNumber is counter for data-events from the reader
    let recordNumber = 0;
    // sequenceNumber is counter for data and error events from the reader
    let sequenceNumber = 0;
    // promises contains record promises from the reader
    const promises = [];
    let readerErrored = false;
    let transformerErrored = false;
    const readerErrors = [];


    // Purge queue before importing records in
    await amqpOperator.checkQueue({queue: `${headers.operation}.${correlationId}`, style: 'messages', purge: true});
    logger.verbose('Reading stream to records');
    logger.debug(`Headers: ${JSON.stringify(headers)}`);

    return new Promise((resolve, reject) => {
      const reader = chooseAndInitReader(contentType);
      reader
        .on('error', err => {
          readerErrored = true;
          sequenceNumber += 1;
          logger.debug(`Reader seq: ${sequenceNumber} error`);
          logError(err);
          const cleanErrorMessage = err.message.replace(/(?<lineBreaks>\r\n|\n|\r)/gmu, ' ');

          readerErrors.push({sequenceNumber, error: cleanErrorMessage});

          // Reader returns "Record is invalid" -error, if the input is a valid array, but an element is not a valid MarcRecord
          const recordErrorRegExp = /^Record is invalid/u;
          const recordError = err instanceof MarcRecordError || recordErrorRegExp.test(err.message);

          logger.debug(`Error is a recordError: ${recordError}`);

          const recordResponseItem = createRecordResponseItem({responseStatus: httpStatus.UNPROCESSABLE_ENTITY, responsePayload: cleanErrorMessage, recordMetadata: getRecordMetadata({record: undefined, number: sequenceNumber}), id: undefined});
          addRecordResponseItem({recordResponseItem, correlationId, mongoOperator})
            .catch(error => {
              logger.debug(`Adding recordResponseItem for errored reader event failed: ${JSON.stringify(error)}`);
              logError(error);
            });

          // failOnError governs per-record "Record is invalid" errors only.
          // Any other (stream-level) reader error fails the bulk by design: the worker cannot
          // distinguish a bad record from a broken source, and must not hand on a silently truncated result set.
          if (failOnError || !recordError) {
            reject(new ApiError(httpStatus.UNPROCESSABLE_ENTITY, `Invalid payload! (${sequenceNumber}) ${cleanErrorMessage}`));
          }
        })
        .on('data', data => {
          sequenceNumber += 1;
          logger.silly(`Reader sequence: ${sequenceNumber} data`);

          if ((readerErrored || transformerErrored) && failOnError) {
            logger.silly(`Reader already errored, no need to handle data.`);
            return;
          }
          recordNumber += 1;
          logger.silly(`Record number ${recordNumber}`);

          // SequenceNumber instead of recordNumber here - failed 'records' count as records
          const recordPromise = transform(data, sequenceNumber);
          // Contain a mid-stream transform rejection (e.g. a sendToQueue failure):
          // without a handler it would be unhandled until Promise.all at 'end' and
          // exit the worker. Fail the bulk instead - a queue failure is a stream-level
          // error, like any non-record reader error.
          recordPromise.catch(error => {
            logger.debug(`Transform of record ${sequenceNumber} failed: ${error.message}`);
            logError(error);
            reject(new ApiError(httpStatus.INTERNAL_SERVER_ERROR, `Queue error! (${sequenceNumber}) ${error.message}`));
          });
          promises.push(recordPromise);

          log100thQueue(recordNumber, 'read');

          async function transform(record, number) {

            logger.debug(`Adding record information to the headers`);
            const getAllSourceIds = headers.operation === OPERATIONS.CREATE;

            logger.debug(`Getting recordMetadata`);
            const recordMetadata = getRecordMetadata({record, number, getAllSourceIds});

            logger.debug(`Getting id - use ${number} for CREATE, get ID from record for UPDATE`);
            // Note: toAlephId faild non-strings
            const id = headers.operation === OPERATIONS.CREATE ? toAlephId(number.toString()) : getIdFromRecord(record);

            logger.debug(`ID: ${id} for ${headers.operation}`);
            if (!id || !isValidAlephId(id)) {
              logger.debug(`Record ${number} has no valid id for ${headers.operation}. Available id: $<${id}>.`);
              const responsePayload = {message: `Invalid payload! Record ${number} has no valid id for ${headers.operation}. Available id: <${id}>.`};
              const recordResponseItem = createRecordResponseItem({responseStatus: httpStatus.UNPROCESSABLE_ENTITY, responsePayload, recordMetadata, id: undefined});
              addRecordResponseItem({recordResponseItem, correlationId, mongoOperator})
                .catch(error => {
                  logger.debug(`Adding recordResponseItem for invalid id failed: ${JSON.stringify(error)}`);
                  logError(error);
                });

              readerErrors.push({sequenceNumber, error: responsePayload});
              transformerErrored = true;

              if (failOnError) {
                reject(new ApiError(httpStatus.UNPROCESSABLE_ENTITY, responsePayload));
                return;
              }
              return;
            }

            const newHeaders = {
              ...headers,
              recordMetadata,
              id
            };

            // Operation CREATE -> f001 new value -> 000000001, 000000002, 000000003....
            logger.debug(`set ${number} as id to CREATE`);
            const recordToQueue = headers.operation === OPERATIONS.CREATE ? updateField001ToParamId(`${number}`, record) : record;
            //const recordToQueue = record;
            const queue = validateRecords ? `${QUEUE_ITEM_STATE.VALIDATOR.PENDING_VALIDATION}.${correlationId}` : `${headers.operation}.${correlationId}`;

            logger.debug(`validateRecords: ${validateRecords}`);
            logger.debug(`queue: ${queue}, newHeaders ${JSON.stringify(newHeaders)}`);
            logger.silly(`recordtoQueue: ${recordToQueue}`);

            // Noops with no validation do not need to go to the queue
            if (validateRecords || !noop) {
              await amqpOperator.sendToQueue({queue, correlationId, headers: newHeaders, data: recordToQueue.toObject()});
              return log100thQueue(number, 'queued');
            }

            const status = headers.operation === OPERATIONS.CREATE ? 'CREATED' : 'UPDATED';
            const databaseId = headers.operation === OPERATIONS.CREATE ? '000000000' : id;
            const recordResponseItem = createRecordResponseItem({responseStatus: status, responsePayload: 'Record read from stream. Noop.', recordMetadata, id: databaseId});
            addRecordResponseItem({recordResponseItem, correlationId, mongoOperator})
              .catch(error => {
                logger.debug(`Adding recordResponseItem for noop failed: ${JSON.stringify(error)}`);
                logError(error);
              });

            return log100thQueue(number, 'noop response created');
          }
        })
        .on('end', async () => {
          logger.debug(`We got end from the reader`);
          await setTimeoutPromise(500); // Makes sure that even slowest promise is in the array
          try {
            const queue = validateRecords ? `${QUEUE_ITEM_STATE.VALIDATOR.PENDING_VALIDATION}.${correlationId}` : `${headers.operation}.${correlationId}`;

            logger.verbose(`Read ${promises.length} records from stream (${recordNumber} recs, ${readerErrors.length} errors from ${sequenceNumber} reader events.)`);
            logger.info(`Sending ${promises.length} records to queue ${queue}! This might take some time!`);
            // Add blobSize, just for completeness sake
            await mongoOperator.setBlobSize({correlationId, blobSize: sequenceNumber});

            if (promises.length === 0) {
              // An empty bulk has no records to validate; failing with 422 is intentional
              // (succeeding would mask an upstream failure), independent of failOnError.
              logger.debug(`Got no record promises from reader stream`);
              reject(new ApiError(httpStatus.UNPROCESSABLE_ENTITY, 'Invalid payload!'));
            } else {
              await Promise.all(promises);
              logger.info(`Request handling done for ${correlationId}`);
            }

            createSplitterReportAndLogs();

            if ((readerErrored || transformerErrored) && failOnError) {
              logger.debug(`Reader or transformer errored, failOnError active, removing the queue.`);
              await amqpOperator.removeQueue(`${headers.operation}.${correlationId}`);
            }
            return resolve();

          } catch (error) {
            logger.debug(`toMarcRecords 'end' handler errored: ${JSON.stringify(error)}`);
            logError(error);
            reject(error);
          }
        });

      function createSplitterReportAndLogs() {

        const splitterReport = {recordNumber, sequenceNumber, readerErrors};

        const splitterLogItem = {
          logItemType: LOG_ITEM_TYPE.SPLITTER_LOG,
          correlationId,
          ...splitterReport
        };

        logger.silly(`${inspect(splitterLogItem, {depth: 6})}`);
        Promise.resolve(mongoLogOperator.addLogItem(splitterLogItem)).catch(error => {
          logger.debug(`Adding splitter log item failed: ${JSON.stringify(error)}`);
          logError(error);
        });

        logger.debug(`Creating splitterReport to queueItem if needed`);
        if ((keepSplitterReport === 'ALL') || (keepSplitterReport === 'ERROR' && (readerErrored || transformerErrored))) { 
          logger.debug(`Got ${readerErrors.length} errors. Pushing report to mongo`);
          Promise.resolve(mongoOperator.pushMessages({correlationId, messages: [splitterReport], messageField: 'splitterReport'})).catch(error => {
            logger.debug(`Pushing splitterReport failed: ${JSON.stringify(error)}`);
            logError(error);
          });
          return;
        }
        return;
      }

    });

    function chooseAndInitReader(contentType) {
      logger.debug(`toMarcRecords/chooseAndInitReader: Choosing reader for contentType: ${contentType}`);
      if (contentType === 'application/alephseq') {
        logger.debug('AlephSeq stream!');
        // 3rd param true: genF001fromSysNo
        return AlephSequential.reader(stream, {subfieldValues: false}, true);
      }

      if (contentType === 'application/json') {
        logger.debug('JSON stream!');
        return Json.reader(stream, {subfieldValues: false});
      }

      if (contentType === 'application/xml') {
        logger.debug('XML stream!');
        return MARCXML.reader(stream, {subfieldValues: false});
      }

      if (contentType === 'application/marc') {
        logger.debug('MARC stream!');
        return ISO2709.reader(stream, {subfieldValues: false});
      }

      // 415 is thrown before any record exists; there is nothing to skip, so it is always fatal.
      throw new ApiError(httpStatus.UNSUPPORTED_MEDIA_TYPE, 'Invalid content-type');
    }

    function log100thQueue(number, operation) {
      if (number % 100 === 0) {
        return logger.debug(`Record ${number} has been ${operation}`);
      }
      return logger.silly(`Record ${number} has been ${operation}`);
    }
  }
}
