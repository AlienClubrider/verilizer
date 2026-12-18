const { SNSClient, PublishCommand } = require('@aws-sdk/client-sns');

const sns = new SNSClient({});

async function publishOrderPlaced(order) {
  await sns.send(new PublishCommand({
    TopicArn: process.env.ORDER_PLACED_TOPIC_ARN,
    Message: JSON.stringify(order),
  }));
}

module.exports = { publishOrderPlaced };
